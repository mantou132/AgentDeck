use std::{
    collections::HashMap,
    fs,
    io::{self, IsTerminal, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use anstream::println;
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::{
    app_data::AppPaths,
    config::{self, DaemonConfig},
    ui,
};

pub const DEFAULT_TIMEOUT_SECS: u64 = 30;

const POLL_INTERVAL: Duration = Duration::from_millis(250);
const ENTER_ALT_SCREEN: &str = "\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J";
const LEAVE_ALT_SCREEN: &str = "\x1b[?25h\x1b[?1049l";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOutcome {
    Connected,
    Hidden,
    TimedOut,
    Interrupted,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PairOutput<'a> {
    relay_url: &'a str,
    pairing_id: &'a str,
    pairing_uri: String,
}

#[derive(Deserialize)]
struct PeerEntry {
    #[serde(default, rename = "attachedAt")]
    attached_at: Option<u64>,
}

type PeerSnapshot = HashMap<String, Option<u64>>;

pub fn is_interactive() -> bool {
    io::stdin().is_terminal() && io::stdout().is_terminal()
}

/// The QR pairing URI; `relayUrl` is only included for a non-default relay so
/// default QR codes stay unchanged.
pub fn pairing_uri(relay_id: &str, relay_url: &str) -> String {
    let mut params = vec![("pairingId", relay_id)];
    if relay_url != config::DEFAULT_RELAY_URL {
        params.push(("relayUrl", relay_url));
    }
    reqwest::Url::parse_with_params("agentdeck://connect", params)
        .expect("valid pairing URI")
        .into()
}

/// Entry point for `agentdeckd pair`.
pub async fn run_command(paths: &AppPaths, timeout_secs: u64, json: bool) -> Result<()> {
    let config = DaemonConfig::read(paths)?;
    let Some(pairing_id) = config.pairing_id() else {
        bail!("daemon is not initialized yet; run `agentdeckd start` first");
    };
    let relay_url = config.relay_url();

    if json {
        let output = PairOutput {
            relay_url,
            pairing_id,
            pairing_uri: pairing_uri(pairing_id, relay_url),
        };
        std::println!("{}", serde_json::to_string_pretty(&output)?);
        return Ok(());
    }

    if !is_interactive() {
        print_plain(pairing_id, relay_url);
        return Ok(());
    }

    let _ = show_interactive(paths, &config, timeout_secs).await?;
    Ok(())
}

/// Interactive pairing screen with alternate buffer, countdown and auto-hide on
/// device connection. Prints a short summary on the main screen after closing.
pub async fn show_interactive(
    paths: &AppPaths,
    config: &DaemonConfig,
    timeout_secs: u64,
) -> Result<PairOutcome> {
    let Some(pairing_id) = config.pairing_id() else {
        bail!("daemon is not initialized yet; run `agentdeckd start` first");
    };
    let relay_url = config.relay_url();
    let peers_file = paths.peers_file();
    let baseline = read_peer_snapshot(&peers_file);

    let outcome = {
        let _guard = TerminalSession::enter()?;
        render_pairing_screen(pairing_id, relay_url, timeout_secs)?;

        let stop = Arc::new(AtomicBool::new(false));
        let (key_tx, mut key_rx) = mpsc::unbounded_channel();
        let key_thread = spawn_key_listener(stop.clone(), key_tx);

        let deadline =
            (timeout_secs > 0).then(|| Instant::now() + Duration::from_secs(timeout_secs));
        let mut last_remaining = deadline.map(|_| timeout_secs);
        let mut tick = tokio::time::interval(POLL_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let outcome = loop {
            tokio::select! {
                action = key_rx.recv() => {
                    match action {
                        Some(KeyAction::Interrupt) => break PairOutcome::Interrupted,
                        Some(KeyAction::Hide) | None => break PairOutcome::Hidden,
                    }
                }
                _ = tokio::signal::ctrl_c() => {
                    break PairOutcome::Interrupted;
                }
                _ = tick.tick() => {
                    let current = read_peer_snapshot(&peers_file);
                    if has_new_peer_activity(&baseline, &current) {
                        break PairOutcome::Connected;
                    }
                    if let Some(deadline) = deadline {
                        let now = Instant::now();
                        if now >= deadline {
                            break PairOutcome::TimedOut;
                        }
                        let remaining = deadline.saturating_duration_since(now).as_secs().saturating_add(1).min(timeout_secs);
                        if last_remaining != Some(remaining) {
                            last_remaining = Some(remaining);
                            let _ = write_footer(Some(remaining));
                        }
                    }
                }
            }
        };

        stop.store(true, Ordering::Relaxed);
        let _ = key_thread.join();
        outcome
    };

    match outcome {
        PairOutcome::Connected => ui::success("Device connected. Pairing code hidden."),
        PairOutcome::TimedOut => {
            ui::note("Pairing code hidden after timeout. Run `agentdeckd pair` to show it again.");
        }
        PairOutcome::Hidden => {
            ui::note("Pairing code hidden. Run `agentdeckd pair` to show it again.");
        }
        PairOutcome::Interrupted => {}
    }

    Ok(outcome)
}

fn print_plain(pairing_id: &str, relay_url: &str) {
    ui::kv("Relay URL", ui::underline(relay_url));
    ui::kv("Pairing ID", ui::cyan(pairing_id));
    println!();
    let uri = pairing_uri(pairing_id, relay_url);
    if let Err(error) = qr2term::print_qr(&uri) {
        tracing::debug!("Cannot print QR code: {error}");
        ui::kv("URI", uri);
    }
    println!();
    ui::print_security_warning();
}

fn render_pairing_screen(pairing_id: &str, relay_url: &str, timeout_secs: u64) -> io::Result<()> {
    println!(
        "{} {}",
        ui::cyan("AgentDeck Pairing"),
        ui::dim(format!("v{}", env!("CARGO_PKG_VERSION")))
    );
    print_plain(pairing_id, relay_url);
    println!();
    write_footer((timeout_secs > 0).then_some(timeout_secs))
}

fn write_footer(remaining_secs: Option<u64>) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    match remaining_secs {
        Some(secs) => write!(
            stdout,
            "\r\x1b[2K{}",
            ui::dim(format!(
                "Hiding in {secs}s · waiting for device · press q or Esc to hide"
            ))
        )?,
        None => write!(
            stdout,
            "\r\x1b[2K{}",
            ui::dim("Waiting for device · press q or Esc to hide")
        )?,
    }
    stdout.flush()
}

fn read_peer_snapshot(path: &Path) -> PeerSnapshot {
    let Ok(content) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    let Ok(peers) = serde_json::from_str::<HashMap<String, PeerEntry>>(&content) else {
        return HashMap::new();
    };
    peers
        .into_iter()
        .map(|(id, entry)| (id, entry.attached_at))
        .collect()
}

fn has_new_peer_activity(baseline: &PeerSnapshot, current: &PeerSnapshot) -> bool {
    current
        .iter()
        .any(|(id, attached_at)| match baseline.get(id) {
            None => true,
            Some(prev) => attached_at > prev,
        })
}

#[derive(Debug, Clone, Copy)]
enum KeyAction {
    Hide,
    Interrupt,
}

#[cfg(unix)]
struct TerminalSession {
    orig_termios: Option<libc::termios>,
}

#[cfg(unix)]
impl TerminalSession {
    fn enter() -> io::Result<Self> {
        let orig_termios = unsafe {
            let mut termios = std::mem::zeroed::<libc::termios>();
            if libc::tcgetattr(libc::STDIN_FILENO, &mut termios) == 0 {
                let mut raw = termios;
                raw.c_lflag &= !(libc::ICANON | libc::ECHO);
                raw.c_cc[libc::VMIN] = 0;
                raw.c_cc[libc::VTIME] = 0;
                let _ = libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw);
                Some(termios)
            } else {
                None
            }
        };

        let mut stdout = io::stdout().lock();
        stdout.write_all(ENTER_ALT_SCREEN.as_bytes())?;
        stdout.flush()?;

        Ok(Self { orig_termios })
    }
}

#[cfg(unix)]
impl Drop for TerminalSession {
    fn drop(&mut self) {
        let mut stdout = io::stdout().lock();
        let _ = stdout.write_all(LEAVE_ALT_SCREEN.as_bytes());
        let _ = stdout.flush();
        if let Some(ref orig) = self.orig_termios {
            unsafe {
                let _ = libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, orig);
            }
        }
    }
}

#[cfg(unix)]
fn spawn_key_listener(
    stop: Arc<AtomicBool>,
    tx: mpsc::UnboundedSender<KeyAction>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut pfd = libc::pollfd {
            fd: libc::STDIN_FILENO,
            events: libc::POLLIN,
            revents: 0,
        };
        let mut buf = [0u8; 8];
        while !stop.load(Ordering::Relaxed) {
            let ready = unsafe { libc::poll(&mut pfd, 1, 100) };
            if ready <= 0 {
                continue;
            }
            if (pfd.revents & libc::POLLIN) == 0 {
                continue;
            }
            let n = unsafe { libc::read(libc::STDIN_FILENO, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                continue;
            }
            for &byte in &buf[..n as usize] {
                match byte {
                    0x03 => {
                        let _ = tx.send(KeyAction::Interrupt);
                        return;
                    }
                    b'q' | b'Q' | 0x1b => {
                        let _ = tx.send(KeyAction::Hide);
                        return;
                    }
                    _ => {}
                }
            }
        }
    })
}

#[cfg(windows)]
struct TerminalSession {
    stdin_handle: windows_sys::Win32::Foundation::HANDLE,
    stdout_handle: windows_sys::Win32::Foundation::HANDLE,
    orig_stdin_mode: Option<u32>,
    orig_stdout_mode: Option<u32>,
}

#[cfg(windows)]
impl TerminalSession {
    fn enter() -> io::Result<Self> {
        use windows_sys::Win32::System::Console::{
            ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT, ENABLE_VIRTUAL_TERMINAL_PROCESSING,
            GetConsoleMode, GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, SetConsoleMode,
        };

        let stdin_handle = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
        let stdout_handle = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };

        let orig_stdin_mode = unsafe {
            let mut mode = 0u32;
            if GetConsoleMode(stdin_handle, &mut mode) != 0 {
                let _ = SetConsoleMode(
                    stdin_handle,
                    mode & !(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT),
                );
                Some(mode)
            } else {
                None
            }
        };

        let orig_stdout_mode = unsafe {
            let mut mode = 0u32;
            if GetConsoleMode(stdout_handle, &mut mode) != 0 {
                let _ = SetConsoleMode(stdout_handle, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
                Some(mode)
            } else {
                None
            }
        };

        let mut stdout = io::stdout().lock();
        stdout.write_all(ENTER_ALT_SCREEN.as_bytes())?;
        stdout.flush()?;

        Ok(Self {
            stdin_handle,
            stdout_handle,
            orig_stdin_mode,
            orig_stdout_mode,
        })
    }
}

#[cfg(windows)]
impl Drop for TerminalSession {
    fn drop(&mut self) {
        use windows_sys::Win32::System::Console::SetConsoleMode;

        let mut stdout = io::stdout().lock();
        let _ = stdout.write_all(LEAVE_ALT_SCREEN.as_bytes());
        let _ = stdout.flush();

        if let Some(mode) = self.orig_stdout_mode {
            unsafe {
                let _ = SetConsoleMode(self.stdout_handle, mode);
            }
        }
        if let Some(mode) = self.orig_stdin_mode {
            unsafe {
                let _ = SetConsoleMode(self.stdin_handle, mode);
            }
        }
    }
}

#[cfg(windows)]
fn spawn_key_listener(
    stop: Arc<AtomicBool>,
    tx: mpsc::UnboundedSender<KeyAction>,
) -> std::thread::JoinHandle<()> {
    use windows_sys::Win32::{
        Foundation::WAIT_OBJECT_0,
        System::{
            Console::{GetStdHandle, INPUT_RECORD, KEY_EVENT, ReadConsoleInputW, STD_INPUT_HANDLE},
            Threading::WaitForSingleObject,
        },
    };

    std::thread::spawn(move || {
        let stdin_handle = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
        while !stop.load(Ordering::Relaxed) {
            let wait = unsafe { WaitForSingleObject(stdin_handle, 100) };
            if wait != WAIT_OBJECT_0 {
                continue;
            }
            let mut record: INPUT_RECORD = unsafe { std::mem::zeroed() };
            let mut read = 0u32;
            let ok = unsafe { ReadConsoleInputW(stdin_handle, &mut record, 1, &mut read) };
            if ok == 0 || read == 0 || record.EventType != KEY_EVENT as u16 {
                continue;
            }
            let key = unsafe { record.Event.KeyEvent };
            if key.bKeyDown == 0 {
                continue;
            }
            let ch = unsafe { key.uChar.UnicodeChar };
            match ch {
                0x03 => {
                    let _ = tx.send(KeyAction::Interrupt);
                    return;
                }
                0x1b | 0x71 | 0x51 => {
                    let _ = tx.send(KeyAction::Hide);
                    return;
                }
                _ => {}
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_uri_includes_custom_relay_only() {
        assert_eq!(
            pairing_uri("adk1_abc", config::DEFAULT_RELAY_URL),
            "agentdeck://connect?pairingId=adk1_abc"
        );
        assert_eq!(
            pairing_uri("adk1_abc", "wss://relay.example/ws?a=1"),
            "agentdeck://connect?pairingId=adk1_abc&relayUrl=wss%3A%2F%2Frelay.example%2Fws%3Fa%\
             3D1"
        );
    }

    #[test]
    fn peer_activity_detects_new_and_reattached_devices() {
        let empty = PeerSnapshot::new();
        assert!(!has_new_peer_activity(&empty, &empty));

        let mut one = PeerSnapshot::new();
        one.insert("dev-1".into(), Some(100));
        assert!(has_new_peer_activity(&empty, &one));
        assert!(!has_new_peer_activity(&one, &one));

        let mut reattached = one.clone();
        reattached.insert("dev-1".into(), Some(105));
        assert!(has_new_peer_activity(&one, &reattached));

        let mut second = one.clone();
        second.insert("dev-2".into(), Some(100));
        assert!(has_new_peer_activity(&one, &second));

        let mut older = PeerSnapshot::new();
        older.insert("dev-1".into(), None);
        assert!(has_new_peer_activity(&older, &one));
    }

    #[test]
    fn read_peer_snapshot_parses_persisted_peers_file() {
        let dir = std::env::temp_dir().join(format!(
            "agentdeck-pair-peers-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("remote_peers_v1.json");
        assert!(read_peer_snapshot(&file).is_empty());

        fs::write(
            &file,
            r#"{"phone-1":{"peerId":1,"attachedAt":1700000000},"legacy":{"peerId":2}}"#,
        )
        .unwrap();
        let snap = read_peer_snapshot(&file);
        assert_eq!(snap.get("phone-1"), Some(&Some(1700000000)));
        assert_eq!(snap.get("legacy"), Some(&None));

        let _ = fs::remove_dir_all(&dir);
    }
}
