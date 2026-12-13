//! `screen_capture`, `screen_stream`, and `screen_input` RPCs: single frame,
//! live push stream, and remote tap input of an app the agent launched on this
//! machine, for the client's `agentdeck-screen` block and live view.
//!
//! Targets:
//! - `ios:<udid|booted>`: iOS Simulator via `simctl` (`ios.rs`). Its alpha mask
//!   carries the exact screen shape (corners, Dynamic Island).
//! - `android:<serial>`: device or emulator via `adb` (`android.rs`). The shape
//!   comes from `dumpsys display` when the system reports it; taps use `adb
//!   shell input tap`.
//! - `browser:<tabId>`: browser tab via the browser4agent extension's local MCP
//!   service (`browser.rs`); `mobile` marks a tab under DevTools device
//!   emulation; taps use CDP `Input.dispatchMouseEvent`.
//!
//! Every result reports the native `width` / `height` and a `frame` the client
//! draws around the picture; the picture itself is a JPEG at most `maxWidth`
//! wide. Shape geometry is in native pixels.

mod android;
mod browser;
mod ios;

use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    io::Cursor,
    process::Output,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

pub use browser::{browser_has_tab, close_browser_tab, list_browser_tabs, open_browser_tab};
use image::{
    ImageFormat, ImageReader, RgbImage,
    codecs::jpeg::JpegEncoder,
    imageops::{self, FilterType},
};
use serde_json::{Value, json};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

const DEFAULT_MAX_WIDTH: u32 = 800;
const LEGACY_STREAM_MAX_DIM: u32 = 960;
const JPEG_QUALITY: u8 = 80;
const STREAM_JPEG_QUALITY: u8 = 60;
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);
const INPUT_TIMEOUT: Duration = Duration::from_secs(5);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(10);
const MAX_IN_FLIGHT_FRAMES: u64 = 2;
const FLOW_CONTROL_ACK_TIMEOUT: Duration = Duration::from_millis(1500);
const LEGACY_PUSH_INTERVAL: Duration = Duration::from_millis(125);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RawPixelFormat {
    Rgba8888,
    Rgbx8888,
    Rgb888,
    Bgra8888,
}

impl RawPixelFormat {
    fn bytes_per_pixel(self) -> usize {
        match self {
            Self::Rgb888 => 3,
            Self::Rgba8888 | Self::Rgbx8888 | Self::Bgra8888 => 4,
        }
    }
}

enum Captured {
    IosPng(Vec<u8>, RgbImage, Value),
    Frame {
        bytes: Vec<u8>,
        frame: Value,
        format: ImageFormat,
        css_viewport: Option<(f64, f64)>,
    },
    RawPixels {
        bytes: Vec<u8>,
        offset: usize,
        width: u32,
        height: u32,
        format: RawPixelFormat,
        frame: Value,
    },
}

impl Captured {
    fn raw_bytes(&self) -> &[u8] {
        match self {
            Captured::IosPng(bytes, _, _) => bytes,
            Captured::Frame { bytes, .. } => bytes,
            Captured::RawPixels { bytes, offset, .. } => &bytes[*offset..],
        }
    }

    fn css_viewport(&self) -> Option<(f64, f64)> {
        match self {
            Captured::Frame { css_viewport, .. } => *css_viewport,
            _ => None,
        }
    }
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn read_jpeg_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    ImageReader::with_format(Cursor::new(bytes), ImageFormat::Jpeg)
        .into_dimensions()
        .map_err(|err| format!("Failed to read JPEG dimensions: {err}"))
}

enum PassthroughOutcome {
    Ready(Result<(Value, Vec<u8>), String>),
    NeedsProcessing(Captured),
}

fn try_passthrough_jpeg(captured: Captured, max_width: u32) -> PassthroughOutcome {
    let Captured::Frame {
        bytes,
        frame,
        format: ImageFormat::Jpeg,
        css_viewport,
    } = captured
    else {
        return PassthroughOutcome::NeedsProcessing(captured);
    };
    let (width, height) = match read_jpeg_dimensions(&bytes) {
        Ok(dims) => dims,
        Err(err) => return PassthroughOutcome::Ready(Err(err)),
    };
    if width <= max_width {
        return PassthroughOutcome::Ready(Ok((
            json!({ "width": width, "height": height, "frame": frame }),
            bytes,
        )));
    }
    PassthroughOutcome::NeedsProcessing(Captured::Frame {
        bytes,
        frame,
        format: ImageFormat::Jpeg,
        css_viewport,
    })
}

fn process_captured(
    captured: Captured,
    max_width: u32,
    quality: u8,
) -> Result<(Value, Vec<u8>), String> {
    match captured {
        Captured::IosPng(_raw, image, frame) => {
            let (width, height) = (image.width(), image.height());
            let jpeg = encode_jpeg(image, max_width, quality)?;
            Ok((
                json!({ "width": width, "height": height, "frame": frame }),
                jpeg,
            ))
        }
        Captured::Frame {
            bytes,
            frame,
            format: ImageFormat::Jpeg,
            ..
        } => {
            let (width, height) = read_jpeg_dimensions(&bytes)?;
            if width <= max_width {
                return Ok((
                    json!({ "width": width, "height": height, "frame": frame }),
                    bytes,
                ));
            }
            let image = image::load_from_memory_with_format(&bytes, ImageFormat::Jpeg)
                .map_err(|err| format!("Failed to decode screenshot: {err}"))?
                .into_rgb8();
            let jpeg = encode_jpeg(image, max_width, quality)?;
            Ok((
                json!({ "width": width, "height": height, "frame": frame }),
                jpeg,
            ))
        }
        Captured::Frame {
            bytes,
            frame,
            format,
            ..
        } => {
            let image = image::load_from_memory_with_format(&bytes, format)
                .map_err(|err| format!("Failed to decode screenshot: {err}"))?
                .into_rgb8();
            let (width, height) = (image.width(), image.height());
            let jpeg = encode_jpeg(image, max_width, quality)?;
            Ok((
                json!({ "width": width, "height": height, "frame": frame }),
                jpeg,
            ))
        }
        Captured::RawPixels {
            bytes,
            offset,
            width,
            height,
            format,
            frame,
        } => {
            let jpeg = encode_raw_pixels_jpeg(
                &bytes[offset..],
                width,
                height,
                format,
                max_width,
                quality,
            )?;
            Ok((
                json!({ "width": width, "height": height, "frame": frame }),
                jpeg,
            ))
        }
    }
}

fn encode_raw_pixels_jpeg(
    pixels: &[u8],
    width: u32,
    height: u32,
    format: RawPixelFormat,
    max_width: u32,
    quality: u8,
) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("Raw screenshot has zero dimensions".to_string());
    }
    let bpp = format.bytes_per_pixel();
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(bpp))
        .ok_or_else(|| "Raw screenshot dimensions overflow".to_string())?;
    if pixels.len() < expected {
        return Err("Truncated raw screenshot buffer".to_string());
    }

    let (out_w, out_h) = if width > max_width {
        let h = (height as u64 * max_width as u64 / width as u64) as u32;
        (max_width, h.max(1))
    } else {
        (width, height)
    };
    let src_w = width as usize;
    let src_h = height as usize;
    let dst_w = out_w as usize;
    let dst_h = out_h as usize;
    let sx_offsets: Vec<usize> = (0..dst_w).map(|x| (x * src_w / dst_w) * bpp).collect();

    let mut rgb = vec![0u8; dst_w * dst_h * 3];
    for y in 0..dst_h {
        let src_row = (y * src_h / dst_h) * src_w * bpp;
        let dst_row = y * dst_w * 3;
        for (x, &sx_off) in sx_offsets.iter().enumerate() {
            let s = src_row + sx_off;
            let d = dst_row + x * 3;
            match format {
                RawPixelFormat::Rgba8888 | RawPixelFormat::Rgbx8888 | RawPixelFormat::Rgb888 => {
                    rgb[d] = pixels[s];
                    rgb[d + 1] = pixels[s + 1];
                    rgb[d + 2] = pixels[s + 2];
                }
                RawPixelFormat::Bgra8888 => {
                    rgb[d] = pixels[s + 2];
                    rgb[d + 1] = pixels[s + 1];
                    rgb[d + 2] = pixels[s];
                }
            }
        }
    }

    let image = RgbImage::from_raw(out_w, out_h, rgb)
        .ok_or_else(|| "Failed to build RGB image from raw screenshot".to_string())?;
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, quality)
        .encode_image(&image)
        .map_err(|err| format!("Failed to encode screenshot: {err}"))?;
    Ok(jpeg)
}

fn encode_jpeg(image: RgbImage, max_width: u32, quality: u8) -> Result<Vec<u8>, String> {
    let image = if image.width() > max_width {
        let height = (image.height() as u64 * max_width as u64 / image.width() as u64) as u32;
        imageops::resize(&image, max_width, height.max(1), FilterType::Nearest)
    } else {
        image
    };
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, quality)
        .encode_image(&image)
        .map_err(|err| format!("Failed to encode screenshot: {err}"))?;
    Ok(jpeg)
}

async fn run(command: &mut Command, name: &str) -> Result<Output, String> {
    let output = command
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|err| format!("Failed to run {name}: {err}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("{name} failed: {}", stderr.trim()));
    }
    Ok(output)
}

fn validate_ratio(name: &str, value: f64) -> Result<f64, String> {
    if !value.is_finite() || !(0.0..=1.0).contains(&value) {
        return Err(format!("Invalid screen {name} coordinate: {value}"));
    }
    Ok(value)
}

fn normalized_to_pixel(ratio: f64, size: u32) -> u32 {
    if size == 0 {
        return 0;
    }
    let clamped = ratio.clamp(0.0, 1.0);
    ((clamped * (size as f64 - 1.0)).round() as u32).min(size - 1)
}

fn normalized_to_css(ratio: f64, size: f64) -> f64 {
    let clamped = ratio.clamp(0.0, 1.0);
    let max_coord = (size - 1.0).max(0.0);
    (clamped * size).min(max_coord)
}

enum ScreenTarget {
    Ios(String),
    Android(String),
    Browser(i64),
}

impl ScreenTarget {
    fn parse(target: &str) -> Result<Self, String> {
        let (kind, id) = target
            .trim()
            .split_once(':')
            .filter(|(kind, id)| ["ios", "android", "browser"].contains(kind) && !id.is_empty())
            .ok_or_else(|| format!("Unsupported screen target: {target}"))?;
        match kind {
            "ios" => Ok(Self::Ios(id.to_string())),
            "android" => Ok(Self::Android(id.to_string())),
            "browser" => {
                let tab_id = id
                    .parse()
                    .map_err(|_| format!("Invalid browser tab id: {id}"))?;
                Ok(Self::Browser(tab_id))
            }
            _ => unreachable!(),
        }
    }

    async fn connect(&self) -> Result<Box<dyn ScreenDriver>, String> {
        match self {
            Self::Ios(udid) => Ok(Box::new(ios::IosDriver::new(udid.clone()))),
            Self::Android(serial) => Ok(Box::new(android::AndroidDriver::new(serial.clone()))),
            Self::Browser(tab_id) => Ok(Box::new(browser::BrowserDriver::connect(*tab_id).await?)),
        }
    }

    async fn connect_stream(
        &self,
        max_width: u32,
        max_height: u32,
    ) -> Result<Box<dyn ScreenDriver>, String> {
        match self {
            Self::Ios(udid) => Ok(Box::new(ios::IosDriver::new(udid.clone()))),
            Self::Android(serial) => Ok(Box::new(android::AndroidDriver::new(serial.clone()))),
            Self::Browser(tab_id) => Ok(Box::new(
                browser::BrowserDriver::connect_stream(*tab_id, max_width, max_height).await?,
            )),
        }
    }
}

trait ScreenDriver: Send {
    fn is_push(&self) -> bool {
        false
    }
    fn min_frame_interval(&self) -> Duration {
        Duration::from_millis(33)
    }
    fn capture(
        &mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Captured, String>> + Send + '_>>;
    fn browser_peer(&self) -> Option<browser::BrowserPeer> {
        None
    }
    fn detach_cdp(
        &mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        Box::pin(async {})
    }
    fn close(&mut self) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        Box::pin(async {})
    }
}

#[cfg(target_os = "macos")]
fn wake_display_briefly() {
    // Declares user activity to wake a sleeping macOS display (restoring
    // CoreDisplay VSync for Chrome's compositor while staying locked); the
    // process self-exits after 5 seconds and is reaped in the background.
    if let Ok(mut child) = Command::new("/usr/bin/caffeinate")
        .args(["-u", "-t", "5"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
    }
}

#[cfg(not(target_os = "macos"))]
fn wake_display_briefly() {}

/// Holds a cross-platform display-awake assertion for the duration of a live
/// browser stream (and wakes an already-asleep macOS display on start).
struct DisplayAwakeGuard {
    _stop: Option<std::sync::mpsc::Sender<()>>,
}

impl DisplayAwakeGuard {
    fn acquire() -> Self {
        wake_display_briefly();
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let spawned = std::thread::Builder::new()
            .name("screen-display-awake".into())
            .spawn(move || {
                let _inhibitor = keepawake::Builder::default()
                    .display(true)
                    .reason("AgentDeck live screen")
                    .app_name("AgentDeck")
                    .app_reverse_domain("com.agentdeck.daemon")
                    .create()
                    .ok();
                let _ = rx.recv();
            });
        Self {
            _stop: spawned.ok().map(|_| tx),
        }
    }
}

async fn capture_raw(target: &str) -> Result<Captured, String> {
    let parsed = ScreenTarget::parse(target)?;
    if matches!(parsed, ScreenTarget::Browser(_)) {
        wake_display_briefly();
    }
    let mut driver = parsed.connect().await?;
    let captured = tokio::time::timeout(CAPTURE_TIMEOUT, driver.capture())
        .await
        .map_err(|_| format!("Timed out capturing {target}"))
        .and_then(|res| res);
    driver.close().await;
    captured
}

pub async fn capture(
    target: &str,
    max_width: Option<u64>,
) -> Result<(Value, Option<Vec<u8>>), String> {
    let max_width = max_width
        .map(|width| width.clamp(160, 2000) as u32)
        .unwrap_or(DEFAULT_MAX_WIDTH);
    let captured = capture_raw(target).await?;
    tokio::task::spawn_blocking(move || {
        let (info, jpeg) = process_captured(captured, max_width, JPEG_QUALITY)?;
        Ok((info, Some(jpeg)))
    })
    .await
    .map_err(|err| format!("Screen capture task failed: {err}"))?
}

struct StreamEntry {
    id: u64,
    token: CancellationToken,
    cdp_input: Arc<AtomicBool>,
    wake: Arc<tokio::sync::Notify>,
    acked_seq: Arc<AtomicU64>,
    ack_notify: Arc<tokio::sync::Notify>,
    browser_peer: Option<browser::BrowserPeer>,
}

struct StreamEntryGuard {
    manager: ScreenStreamManager,
    peer_id: u64,
    target: String,
    stream_id: u64,
}

impl Drop for StreamEntryGuard {
    fn drop(&mut self) {
        self.manager
            .remove_if_matches(self.peer_id, &self.target, self.stream_id);
    }
}

/// Tracks active screen streams per `(peer_id, target)`, cancelling the
/// previous loop when a client starts a new stream, stops it, or disconnects.
#[derive(Clone, Default)]
pub struct ScreenStreamManager {
    streams: Arc<Mutex<HashMap<(u64, String), StreamEntry>>>,
    frame_sizes: Arc<Mutex<HashMap<String, (u32, u32)>>>,
    browser_viewports: Arc<Mutex<HashMap<String, ((u32, u32), (f64, f64))>>>,
    next_id: Arc<AtomicU64>,
}

struct StreamHandle {
    id: u64,
    token: CancellationToken,
    cdp_input: Arc<AtomicBool>,
    wake: Arc<tokio::sync::Notify>,
    acked_seq: Arc<AtomicU64>,
    ack_notify: Arc<tokio::sync::Notify>,
    _guard: StreamEntryGuard,
}

impl ScreenStreamManager {
    fn register(&self, peer_id: u64, target: &str) -> StreamHandle {
        let target = target.trim();
        let stream_id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let token = CancellationToken::new();
        let cdp_input = Arc::new(AtomicBool::new(false));
        let wake = Arc::new(tokio::sync::Notify::new());
        let acked_seq = Arc::new(AtomicU64::new(0));
        let ack_notify = Arc::new(tokio::sync::Notify::new());
        {
            let mut streams = self.streams.lock().expect("lock poisoned");
            if let Some(old) = streams.insert(
                (peer_id, target.to_string()),
                StreamEntry {
                    id: stream_id,
                    token: token.clone(),
                    cdp_input: cdp_input.clone(),
                    wake: wake.clone(),
                    acked_seq: acked_seq.clone(),
                    ack_notify: ack_notify.clone(),
                    browser_peer: None,
                },
            ) {
                old.token.cancel();
            }
        }
        let guard = StreamEntryGuard {
            manager: self.clone(),
            peer_id,
            target: target.to_string(),
            stream_id,
        };
        StreamHandle {
            id: stream_id,
            token,
            cdp_input,
            wake,
            acked_seq,
            ack_notify,
            _guard: guard,
        }
    }

    pub fn ack_stream(&self, peer_id: u64, target: &str, seq: u64) {
        let key = (peer_id, target.trim().to_string());
        let streams = self.streams.lock().expect("lock poisoned");
        if let Some(entry) = streams.get(&key) {
            entry.acked_seq.fetch_max(seq, Ordering::AcqRel);
            entry.ack_notify.notify_one();
        }
    }

    fn wake_target(&self, target: &str) {
        let target = target.trim();
        let streams = self.streams.lock().expect("lock poisoned");
        for ((_, t), entry) in streams.iter() {
            if t == target {
                entry.wake.notify_one();
            }
        }
    }

    fn attach_browser_peer(
        &self,
        peer_id: u64,
        target: &str,
        stream_id: u64,
        browser_peer: browser::BrowserPeer,
    ) {
        let mut streams = self.streams.lock().expect("lock poisoned");
        let key = (peer_id, target.trim().to_string());
        if let Some(entry) = streams.get_mut(&key)
            && entry.id == stream_id
        {
            entry.browser_peer = Some(browser_peer);
        }
    }

    fn browser_stream(&self, target: &str) -> Option<(browser::BrowserPeer, bool)> {
        let target = target.trim();
        let streams = self.streams.lock().expect("lock poisoned");
        let mut peer = None;
        let mut cdp_attached = false;
        for ((_, t), entry) in streams.iter() {
            if t == target {
                if entry.cdp_input.load(Ordering::Relaxed) {
                    cdp_attached = true;
                }
                if peer.is_none()
                    && let Some(p) = &entry.browser_peer
                {
                    peer = Some(p.clone());
                }
            }
        }
        peer.map(|p| (p, cdp_attached))
    }

    fn remove_if_matches(&self, peer_id: u64, target: &str, stream_id: u64) {
        let mut streams = self.streams.lock().expect("lock poisoned");
        let key = (peer_id, target.trim().to_string());
        if streams.get(&key).is_some_and(|entry| entry.id == stream_id) {
            streams.remove(&key);
        }
    }

    fn has_other_stream(&self, peer_id: u64, target: &str, stream_id: u64) -> bool {
        let target = target.trim();
        self.streams
            .lock()
            .expect("lock poisoned")
            .iter()
            .any(|((pid, t), entry)| t == target && (*pid != peer_id || entry.id != stream_id))
    }

    fn mark_cdp_input(&self, target: &str) -> bool {
        let target = target.trim();
        let streams = self.streams.lock().expect("lock poisoned");
        let mut found = false;
        for ((_, t), entry) in streams.iter() {
            if t == target {
                entry.cdp_input.store(true, Ordering::Relaxed);
                found = true;
            }
        }
        found
    }

    fn record_frame_size(&self, target: &str, width: u32, height: u32) {
        if width > 0 && height > 0 {
            self.frame_sizes
                .lock()
                .expect("lock poisoned")
                .insert(target.trim().to_string(), (width, height));
        }
    }

    fn frame_size(&self, target: &str) -> Option<(u32, u32)> {
        self.frame_sizes
            .lock()
            .expect("lock poisoned")
            .get(target.trim())
            .copied()
    }

    fn cached_browser_viewport(&self, target: &str, frame_size: (u32, u32)) -> Option<(f64, f64)> {
        self.browser_viewports
            .lock()
            .expect("lock poisoned")
            .get(target.trim())
            .and_then(|(cached_frame, viewport)| (*cached_frame == frame_size).then_some(*viewport))
    }

    fn record_browser_viewport(&self, target: &str, frame_size: (u32, u32), viewport: (f64, f64)) {
        self.browser_viewports
            .lock()
            .expect("lock poisoned")
            .insert(target.trim().to_string(), (frame_size, viewport));
    }

    fn clear_browser_viewport(&self, target: &str) {
        self.browser_viewports
            .lock()
            .expect("lock poisoned")
            .remove(target.trim());
    }

    pub fn stop_stream(&self, peer_id: u64, target: &str) {
        if let Some(entry) = self
            .streams
            .lock()
            .expect("lock poisoned")
            .remove(&(peer_id, target.trim().to_string()))
        {
            entry.token.cancel();
        }
    }

    pub fn stop_peer(&self, peer_id: u64) {
        let mut streams = self.streams.lock().expect("lock poisoned");
        let keys: Vec<(u64, String)> = streams
            .keys()
            .filter(|(pid, _)| *pid == peer_id)
            .cloned()
            .collect();
        for key in keys {
            if let Some(entry) = streams.remove(&key) {
                entry.token.cancel();
            }
        }
    }

    pub fn stop_all(&self) {
        let mut streams = self.streams.lock().expect("lock poisoned");
        for (_, entry) in streams.drain() {
            entry.token.cancel();
        }
    }

    pub async fn tap(&self, target: &str, x: f64, y: f64) -> Result<(), String> {
        let started = tokio::time::Instant::now();
        let x = validate_ratio("x", x)?;
        let y = validate_ratio("y", y)?;
        let target_key = target.trim();
        let result = match ScreenTarget::parse(target_key)? {
            ScreenTarget::Android(serial) => {
                let (width, height) = match self.frame_size(target_key) {
                    Some(size) => size,
                    None => {
                        let size =
                            tokio::time::timeout(INPUT_TIMEOUT, android::display_size(&serial))
                                .await
                                .map_err(|_| {
                                    format!("Timed out querying display size for {target_key}")
                                })??;
                        self.record_frame_size(target_key, size.0, size.1);
                        size
                    }
                };
                let px = normalized_to_pixel(x, width);
                let py = normalized_to_pixel(y, height);
                let result = tokio::time::timeout(INPUT_TIMEOUT, android::tap(&serial, px, py))
                    .await
                    .map_err(|_| format!("Timed out sending tap to {target_key}"))?;
                if result.is_ok() {
                    self.wake_target(target_key);
                }
                result
            }
            ScreenTarget::Browser(tab_id) => {
                let frame_size = self.frame_size(target_key);
                let fast_outcome = if let Some(viewport) =
                    frame_size.and_then(|size| self.cached_browser_viewport(target_key, size))
                {
                    match tokio::time::timeout(
                        INPUT_TIMEOUT,
                        browser::tap_fast(tab_id, x, y, viewport),
                    )
                    .await
                    {
                        Ok(browser::FastTapResult::Handled) => {
                            self.wake_target(target_key);
                            Some(Ok(()))
                        }
                        Ok(browser::FastTapResult::Error(err)) => {
                            self.clear_browser_viewport(target_key);
                            Some(Err(err))
                        }
                        Ok(browser::FastTapResult::Unavailable) => None,
                        Err(_) => Some(Err(format!("Timed out sending tap to {target_key}"))),
                    }
                } else {
                    None
                };

                if let Some(outcome) = fast_outcome {
                    outcome
                } else {
                    let (peer, temp_client, cdp_attached) = match self.browser_stream(target_key) {
                        Some((peer, cdp_attached)) => {
                            // Mark before dispatch so a concurrent stream
                            // shutdown still detaches CDP.
                            self.mark_cdp_input(target_key);
                            (peer, None, cdp_attached)
                        }
                        None => {
                            let client = browser::connect_browser4agent().await?;
                            let peer = client.peer().clone();
                            (peer, Some(client), false)
                        }
                    };
                    let cached_viewport = if cdp_attached {
                        frame_size.and_then(|size| self.cached_browser_viewport(target_key, size))
                    } else {
                        None
                    };
                    let result = tokio::time::timeout(
                        INPUT_TIMEOUT,
                        browser::tap(&peer, tab_id, x, y, cached_viewport),
                    )
                    .await
                    .map_err(|_| format!("Timed out sending tap to {target_key}"))
                    .and_then(|res| res);
                    match &result {
                        Ok(viewport) => {
                            if let Some(size) = frame_size {
                                self.record_browser_viewport(target_key, size, *viewport);
                            }
                            if !self.mark_cdp_input(target_key) {
                                browser::detach_cdp(&peer, tab_id).await;
                                self.clear_browser_viewport(target_key);
                            } else {
                                self.wake_target(target_key);
                            }
                        }
                        Err(_) => {
                            self.clear_browser_viewport(target_key);
                        }
                    }
                    if let Some(client) = temp_client {
                        let _ = client.cancel().await;
                    }
                    result.map(|_| ())
                }
            }
            ScreenTarget::Ios(_) => {
                Err("Tap input is not supported for iOS Simulator yet".to_string())
            }
        };
        if started.elapsed() > Duration::from_secs(1) {
            tracing::warn!(
                "Slow screen tap on {target_key}: {:?} (ok={})",
                started.elapsed(),
                result.is_ok()
            );
        }
        result
    }

    pub async fn start_stream(
        &self,
        peer_id: u64,
        target: &str,
        max_width: Option<u64>,
        max_height: Option<u64>,
        flow_control: bool,
        ctx: crate::peer::CallCtx,
    ) -> Result<Value, String> {
        let dim_cap = if flow_control {
            2000
        } else {
            LEGACY_STREAM_MAX_DIM as u64
        };
        let max_width = max_width
            .map(|width| width.clamp(160, dim_cap) as u32)
            .unwrap_or(DEFAULT_MAX_WIDTH);
        let max_height = max_height
            .map(|height| height.clamp(160, dim_cap) as u32)
            .unwrap_or(max_width);
        let parsed_target = ScreenTarget::parse(target)?;

        // Register before `connect_stream()` so a stop or disconnect arriving
        // while connecting cancels this stream immediately.
        let StreamHandle {
            id: stream_id,
            token: loop_token,
            cdp_input,
            wake,
            acked_seq,
            ack_notify,
            _guard,
        } = self.register(peer_id, target);
        let _display_guard =
            matches!(parsed_target, ScreenTarget::Browser(_)).then(DisplayAwakeGuard::acquire);
        let mut driver = tokio::select! {
            _ = loop_token.cancelled() => return Ok(json!({ "stopped": true })),
            res = parsed_target.connect_stream(max_width, max_height) => res?,
        };
        if let Some(browser_peer) = driver.browser_peer() {
            self.attach_browser_peer(peer_id, target, stream_id, browser_peer);
        }

        let target_str = target.trim().to_string();
        let is_push = driver.is_push();
        let min_frame_duration = driver.min_frame_interval();
        // Opaque per-stream key so Relay coalesces unsent frames without
        // exposing target identifiers (UDID, serial, tab id) in plaintext.
        let replace_key = format!("s:{stream_id}");
        let mut last_hash: Option<u64> = None;
        let mut sent_seq: u64 = 0;
        let mut last_emitted = tokio::time::Instant::now() - LEGACY_PUSH_INTERVAL;
        let mut consecutive_errors = 0;
        let mut stream_error = None;

        while !loop_token.is_cancelled() {
            // Apply client flow control (or conservative pacing for clients
            // that don't send `screen_stream_ack`) before pulling the next
            // frame. Push drivers keep draining into a 1-slot latest-frame
            // buffer in the background, so waking up yields the newest frame.
            if flow_control
                && sent_seq.saturating_sub(acked_seq.load(Ordering::Acquire))
                    >= MAX_IN_FLIGHT_FRAMES
            {
                let ack_deadline = tokio::time::Instant::now() + FLOW_CONTROL_ACK_TIMEOUT;
                while !loop_token.is_cancelled()
                    && sent_seq.saturating_sub(acked_seq.load(Ordering::Acquire))
                        >= MAX_IN_FLIGHT_FRAMES
                {
                    let rem = ack_deadline.saturating_duration_since(tokio::time::Instant::now());
                    if rem.is_zero() {
                        break;
                    }
                    tokio::select! {
                        _ = loop_token.cancelled() => break,
                        _ = ack_notify.notified() => {}
                        _ = tokio::time::sleep(rem) => break,
                    }
                }
            } else if !flow_control && is_push && last_emitted.elapsed() < LEGACY_PUSH_INTERVAL {
                let rem = LEGACY_PUSH_INTERVAL - last_emitted.elapsed();
                tokio::select! {
                    _ = loop_token.cancelled() => break,
                    _ = tokio::time::sleep(rem) => {}
                }
            }
            if loop_token.is_cancelled() {
                break;
            }

            let frame_start = tokio::time::Instant::now();
            let capture_res = if is_push {
                let next_fut = driver.capture();
                tokio::pin!(next_fut);
                let mut outcome = None;
                loop {
                    tokio::select! {
                        _ = loop_token.cancelled() => break,
                        res = &mut next_fut => {
                            outcome = Some(res);
                            break;
                        }
                        _ = tokio::time::sleep(KEEPALIVE_INTERVAL) => {
                            ctx.emit(json!({ "keepalive": true }));
                            last_emitted = tokio::time::Instant::now();
                        }
                    }
                }
                match outcome {
                    Some(res) => res,
                    None => break,
                }
            } else {
                tokio::select! {
                    _ = loop_token.cancelled() => break,
                    res = tokio::time::timeout(CAPTURE_TIMEOUT, driver.capture()) => match res {
                        Ok(inner) => inner,
                        Err(_) => Err(format!("Timed out capturing {target_str}")),
                    },
                }
            };

            match capture_res {
                Ok(captured) => {
                    consecutive_errors = 0;
                    if !is_push {
                        let current_hash = hash_bytes(captured.raw_bytes());
                        if last_hash == Some(current_hash) {
                            // Screen unchanged: zero-bandwidth static
                            // detection, with a periodic lightweight keepalive
                            // so the client's inactivity timer does not expire
                            // on idle screens.
                            if last_emitted.elapsed() >= KEEPALIVE_INTERVAL {
                                ctx.emit(json!({ "keepalive": true }));
                                last_emitted = tokio::time::Instant::now();
                            }
                            let idle_sleep = min_frame_duration.max(Duration::from_millis(50));
                            tokio::select! {
                                _ = loop_token.cancelled() => break,
                                _ = wake.notified() => {}
                                _ = tokio::time::sleep(idle_sleep) => {}
                            }
                            continue;
                        }
                        last_hash = Some(current_hash);
                    }

                    let css_viewport = captured.css_viewport();
                    let processed = match try_passthrough_jpeg(captured, max_width) {
                        PassthroughOutcome::Ready(res) => Ok(res),
                        PassthroughOutcome::NeedsProcessing(captured) => tokio::select! {
                            _ = loop_token.cancelled() => break,
                            res = tokio::task::spawn_blocking(move || {
                                process_captured(captured, max_width, STREAM_JPEG_QUALITY)
                            }) => res,
                        },
                    };

                    if loop_token.is_cancelled() {
                        break;
                    }

                    match processed {
                        Ok(Ok((mut info, bytes))) => {
                            if let (Some(w), Some(h)) = (
                                info.get("width").and_then(Value::as_u64),
                                info.get("height").and_then(Value::as_u64),
                            ) {
                                let size = (w as u32, h as u32);
                                self.record_frame_size(&target_str, size.0, size.1);
                                if let Some(viewport) = css_viewport {
                                    self.record_browser_viewport(&target_str, size, viewport);
                                }
                            }
                            sent_seq += 1;
                            if let Value::Object(ref mut map) = info {
                                map.insert("seq".to_string(), json!(sent_seq));
                            }
                            ctx.emit_with_bytes(info, bytes, Some(replace_key.clone()));
                            last_emitted = tokio::time::Instant::now();
                        }
                        Ok(Err(err)) => {
                            tracing::warn!(
                                "Failed to process screen frame for {target_str}: {err}"
                            );
                        }
                        Err(err) => {
                            tracing::warn!("Screen process task panicked for {target_str}: {err}");
                        }
                    }

                    if !is_push {
                        // Pace active frames up to target FPS without extra
                        // latency.
                        let elapsed = frame_start.elapsed();
                        if elapsed < min_frame_duration {
                            tokio::select! {
                                _ = loop_token.cancelled() => break,
                                _ = wake.notified() => {}
                                _ = tokio::time::sleep(min_frame_duration - elapsed) => {}
                            }
                        }
                    }
                }
                Err(err) => {
                    if is_push {
                        stream_error = Some(err);
                        break;
                    }
                    consecutive_errors += 1;
                    tracing::debug!("Screen capture error for {target_str}: {err}");
                    if consecutive_errors >= 5 {
                        stream_error = Some(err);
                        break;
                    }
                    tokio::select! {
                        _ = loop_token.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                    }
                }
            }
        }

        if !self.has_other_stream(peer_id, &target_str, stream_id) {
            self.clear_browser_viewport(&target_str);
            if cdp_input.load(Ordering::Relaxed) {
                driver.detach_cdp().await;
            }
        }
        driver.close().await;
        match stream_error {
            Some(err) => Err(err),
            None => Ok(json!({ "stopped": true })),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_invalid_targets() {
        assert!(capture("ios:", None).await.is_err());
        assert!(capture("window:Safari", None).await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_run_kills_the_child_process() {
        let pid_file = std::env::temp_dir().join(format!(
            "agentdeck-screen-capture-pid-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&pid_file);
        let pid = {
            let mut command = Command::new("/bin/sh");
            command
                .args(["-c", "echo $$ > \"$1\"; exec sleep 60", "_"])
                .arg(&pid_file);
            let task = run(&mut command, "sleep");
            tokio::pin!(task);
            tokio::select! {
                result = &mut task => panic!("sleep exited unexpectedly: {result:?}"),
                pid = async {
                    loop {
                        if let Ok(content) = std::fs::read_to_string(&pid_file) {
                            let trimmed = content.trim();
                            if !trimmed.is_empty() {
                                return trimmed.to_string();
                            }
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                } => pid,
            }
        };
        let _ = std::fs::remove_file(&pid_file);

        let mut alive = true;
        for _ in 0..50 {
            let status = Command::new("kill")
                .args(["-0", &pid])
                .output()
                .await
                .unwrap()
                .status;
            if !status.success() {
                alive = false;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!alive, "child process {pid} survived after run was dropped");
    }

    #[test]
    fn hashes_detect_screen_changes() {
        let frame1 = b"screen_pixel_data_frame_1";
        let frame2 = b"screen_pixel_data_frame_1";
        let frame3 = b"screen_pixel_data_frame_2";
        assert_eq!(hash_bytes(frame1), hash_bytes(frame2));
        assert_ne!(hash_bytes(frame1), hash_bytes(frame3));
    }

    #[test]
    fn jpeg_within_max_width_passes_through_without_reencoding() {
        let image = RgbImage::from_pixel(32, 64, image::Rgb([12, 34, 56]));
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
            .encode_image(&image)
            .unwrap();
        let frame = json!({ "kind": "phone", "cornerRadius": 48 });

        let (info, output) = process_captured(
            Captured::Frame {
                bytes: jpeg.clone(),
                frame: frame.clone(),
                format: ImageFormat::Jpeg,
                css_viewport: None,
            },
            DEFAULT_MAX_WIDTH,
            JPEG_QUALITY,
        )
        .unwrap();

        assert_eq!(info["width"], 32);
        assert_eq!(info["height"], 64);
        assert_eq!(info["frame"], frame);
        assert_eq!(output, jpeg);
    }

    #[test]
    fn jpeg_wider_than_max_width_is_resized() {
        let image = RgbImage::from_pixel(320, 160, image::Rgb([12, 34, 56]));
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
            .encode_image(&image)
            .unwrap();
        let frame = json!({ "kind": "browser", "title": "t", "url": "https://a", "mobile": false });

        let (info, output) = process_captured(
            Captured::Frame {
                bytes: jpeg,
                frame: frame.clone(),
                format: ImageFormat::Jpeg,
                css_viewport: None,
            },
            160,
            STREAM_JPEG_QUALITY,
        )
        .unwrap();

        assert_eq!(info["width"], 320);
        assert_eq!(info["height"], 160);
        assert_eq!(info["frame"], frame);
        let (out_w, out_h) = ImageReader::with_format(Cursor::new(&output), ImageFormat::Jpeg)
            .into_dimensions()
            .unwrap();
        assert_eq!((out_w, out_h), (160, 80));
    }

    #[tokio::test]
    async fn screen_stream_manager_cancels_active_stream() {
        let manager = ScreenStreamManager::default();
        let handle = manager.register(1, "test:target");

        assert!(!handle.token.is_cancelled());
        manager.stop_stream(1, "test:target");
        assert!(handle.token.is_cancelled());
        assert!(
            !manager
                .streams
                .lock()
                .unwrap()
                .contains_key(&(1, "test:target".to_string()))
        );
    }

    #[tokio::test]
    async fn replacing_stream_does_not_let_old_guard_cancel_new_stream() {
        let manager = ScreenStreamManager::default();
        let handle_a = manager.register(1, "test:target");
        let handle_b = manager.register(1, "test:target");

        assert!(handle_a.token.is_cancelled());
        assert!(!handle_b.token.is_cancelled());

        drop(handle_a);

        assert!(!handle_b.token.is_cancelled());
        assert!(
            manager
                .streams
                .lock()
                .unwrap()
                .contains_key(&(1, "test:target".to_string()))
        );
    }

    #[tokio::test]
    async fn stop_peer_and_stop_all_isolate_streams_by_peer() {
        let manager = ScreenStreamManager::default();
        let h1 = manager.register(1, "ios:booted");
        let h2 = manager.register(1, "browser:1");
        let h3 = manager.register(2, "ios:booted");

        manager.stop_peer(1);
        assert!(h1.token.is_cancelled());
        assert!(h2.token.is_cancelled());
        assert!(!h3.token.is_cancelled());

        manager.stop_all();
        assert!(h3.token.is_cancelled());
        assert!(manager.streams.lock().unwrap().is_empty());
    }

    #[test]
    fn maps_normalized_coordinates_within_bounds() {
        assert_eq!(normalized_to_pixel(0.0, 1080), 0);
        assert_eq!(normalized_to_pixel(0.5, 1080), 540);
        assert_eq!(normalized_to_pixel(1.0, 1080), 1079);
        assert_eq!(normalized_to_pixel(0.5, 0), 0);

        assert_eq!(normalized_to_css(0.0, 390.0), 0.0);
        assert_eq!(normalized_to_css(0.5, 390.0), 195.0);
        assert_eq!(normalized_to_css(1.0, 390.0), 389.0);
    }

    #[tokio::test]
    async fn tap_validates_coordinates_and_rejects_ios() {
        let manager = ScreenStreamManager::default();
        assert!(manager.tap("android:emu", -0.1, 0.5).await.is_err());
        assert!(manager.tap("android:emu", 0.5, 1.1).await.is_err());
        assert!(manager.tap("android:emu", f64::NAN, 0.5).await.is_err());
        assert!(manager.tap("window:Safari", 0.5, 0.5).await.is_err());
        let err = manager.tap("ios:booted", 0.5, 0.5).await.unwrap_err();
        assert!(err.contains("iOS Simulator"));
    }

    #[tokio::test]
    async fn mark_cdp_input_and_other_stream_track_active_browser_streams() {
        let manager = ScreenStreamManager::default();
        assert!(!manager.mark_cdp_input("browser:7"));

        let h1 = manager.register(1, "browser:7");
        let h2 = manager.register(2, "browser:7");
        assert!(manager.mark_cdp_input("browser:7"));
        assert!(h1.cdp_input.load(Ordering::Relaxed));
        assert!(h2.cdp_input.load(Ordering::Relaxed));
        assert!(manager.has_other_stream(1, "browser:7", h1.id));

        manager.stop_stream(2, "browser:7");
        assert!(!manager.has_other_stream(1, "browser:7", h1.id));
    }

    #[test]
    fn raw_pixels_downscales_and_encodes_jpeg() {
        let mut bytes = vec![0u8; 16 + 320 * 160 * 4];
        for px in bytes[16..].chunks_exact_mut(4) {
            px.copy_from_slice(&[20, 40, 200, 255]); // BGRA -> RGB (200, 40, 20)
        }
        let frame = json!({ "kind": "phone", "cornerRadius": 0 });
        let (info, jpeg) = process_captured(
            Captured::RawPixels {
                bytes,
                offset: 16,
                width: 320,
                height: 160,
                format: RawPixelFormat::Bgra8888,
                frame: frame.clone(),
            },
            160,
            STREAM_JPEG_QUALITY,
        )
        .unwrap();

        assert_eq!(info["width"], 320);
        assert_eq!(info["height"], 160);
        assert_eq!(info["frame"], frame);
        let decoded = image::load_from_memory_with_format(&jpeg, ImageFormat::Jpeg)
            .unwrap()
            .into_rgb8();
        assert_eq!(decoded.dimensions(), (160, 80));
        let [r, g, b] = decoded.get_pixel(80, 40).0;
        assert!(
            r > 180 && g < 60 && b < 40,
            "unexpected pixel ({r}, {g}, {b})"
        );
    }

    #[test]
    fn browser_viewport_cache_invalidates_when_frame_size_changes() {
        let manager = ScreenStreamManager::default();
        manager.record_browser_viewport("browser:9", (1280, 720), (640.0, 360.0));
        assert_eq!(
            manager.cached_browser_viewport("browser:9", (1280, 720)),
            Some((640.0, 360.0))
        );
        assert_eq!(
            manager.cached_browser_viewport("browser:9", (800, 600)),
            None
        );
        manager.clear_browser_viewport("browser:9");
        assert_eq!(
            manager.cached_browser_viewport("browser:9", (1280, 720)),
            None
        );
    }
}
