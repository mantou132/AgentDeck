//! `agentdeckd extension`: pairs the AgentDeck browser extension with this
//! computer. Serves a built-in setup page and one-time pairing endpoint on a
//! short-lived loopback server.

use std::{
    convert::Infallible,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    process::{Command, Stdio},
    time::Duration,
};

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chacha20poly1305::aead::{OsRng, rand_core::RngCore};
use http_body_util::Full;
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use tokio::net::TcpListener;

use crate::{
    app_data::AppPaths,
    config::{DEFAULT_RELAY_URL, DaemonConfig},
    ui,
};

const PAIRING_PAGE: &str = include_str!("../assets/extension-pair.html");
const EXTENSION_INSTALL_URL: &str = "https://agentdeck.xianqiao.wang/extension";
const WAIT_TIMEOUT: Duration = Duration::from_secs(600);
const POLL_INTERVAL: Duration = Duration::from_millis(200);

struct Setup {
    token: String,
    pairing_id: String,
    relay_url: String,
    /// The setup page loaded in a browser.
    ready: AtomicBool,
    /// It found the extension (its content script marks the page).
    installed: AtomicBool,
    paired: AtomicBool,
}

enum Outcome {
    Paired,
    TimedOut,
    Interrupted,
}

pub(crate) async fn run_command(paths: &AppPaths) -> Result<()> {
    let config = DaemonConfig::read(paths)?;
    let Some(pairing_id) = config.pairing_id() else {
        bail!("daemon is not initialized yet; run `agentdeckd start` first");
    };

    let setup = Arc::new(Setup {
        token: generate_token(),
        pairing_id: pairing_id.to_owned(),
        relay_url: config.relay_url().to_owned(),
        ready: AtomicBool::new(false),
        installed: AtomicBool::new(false),
        paired: AtomicBool::new(false),
    });

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .context("failed to bind the local extension pairing server")?;
    let port = listener
        .local_addr()
        .context("failed to read the local extension pairing address")?
        .port();
    let page_url = format!(
        "http://127.0.0.1:{port}/?agentdeck_pair=1&token={}",
        setup.token
    );
    let server = tokio::spawn(serve(listener, setup.clone()));

    ui::note(format!(
        "Waiting for the AgentDeck extension in the setup page: {}",
        ui::underline(&page_url)
    ));
    open_in_browser(&page_url);

    let outcome = tokio::select! {
        _ = tokio::signal::ctrl_c() => Outcome::Interrupted,
        outcome = wait_ready_and_pair(setup.clone()) => outcome,
        _ = tokio::time::sleep(WAIT_TIMEOUT) => Outcome::TimedOut,
    };

    match outcome {
        Outcome::Paired => {
            // Let the pending response finish writing before the server stops.
            tokio::time::sleep(Duration::from_millis(500)).await;
            server.abort();
            ui::success("Browser extension paired with this computer.");
            ui::note("Open the AgentDeck side panel from the browser toolbar.");
        }
        Outcome::TimedOut => {
            server.abort();
            ui::note(
                "Timed out waiting for the AgentDeck extension; run `agentdeckd extension` again.",
            );
        }
        Outcome::Interrupted => {
            server.abort();
            ui::note("Stopped waiting for the AgentDeck extension.");
        }
    }
    Ok(())
}

fn generate_token() -> String {
    let mut bytes = [0u8; 24];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

async fn wait_paired(setup: Arc<Setup>) {
    while !setup.paired.load(Ordering::SeqCst) {
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

/// Once the setup page is open, send a browser without the extension to the
/// store; browsers cannot open tabs without a user gesture on their own.
async fn wait_ready_and_pair(setup: Arc<Setup>) -> Outcome {
    while !setup.ready.load(Ordering::SeqCst) && !setup.paired.load(Ordering::SeqCst) {
        tokio::time::sleep(POLL_INTERVAL).await;
    }
    if !setup.installed.load(Ordering::SeqCst) && !setup.paired.load(Ordering::SeqCst) {
        ui::note("AgentDeck extension not detected; opening the browser extension store...");
        open_in_browser(EXTENSION_INSTALL_URL);
    }
    wait_paired(setup).await;
    Outcome::Paired
}

async fn serve(listener: TcpListener, setup: Arc<Setup>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            return;
        };
        let setup = setup.clone();
        tokio::spawn(async move {
            let service = service_fn(move |request| handle(request, setup.clone()));
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}

async fn handle(
    request: Request<Incoming>,
    setup: Arc<Setup>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    if request.method() != Method::GET {
        return Ok(response(
            StatusCode::METHOD_NOT_ALLOWED,
            "text/plain; charset=utf-8",
            "Method not allowed".to_owned(),
        ));
    }

    if request.uri().path() == "/" {
        return Ok(response(
            StatusCode::OK,
            "text/html; charset=utf-8",
            PAIRING_PAGE.to_owned(),
        ));
    }

    if request.uri().path() == "/ready" {
        setup.installed.store(
            request.uri().query() == Some("installed=1"),
            Ordering::SeqCst,
        );
        setup.ready.store(true, Ordering::SeqCst);
        return Ok(response(
            StatusCode::OK,
            "text/plain; charset=utf-8",
            "ok".to_owned(),
        ));
    }

    if matches_token_path(request.uri().path(), &setup.token)
        && !setup.paired.swap(true, Ordering::SeqCst)
    {
        return Ok(response(
            StatusCode::OK,
            "application/json",
            pairing_payload(&setup),
        ));
    }

    Ok(response(
        StatusCode::NOT_FOUND,
        "text/plain; charset=utf-8",
        "Not found".to_owned(),
    ))
}

/// The default relay is omitted, like the pairing QR, so extensions keep
/// following the app's default instead of pinning today's URL.
fn pairing_payload(setup: &Setup) -> String {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Payload<'a> {
        pairing_id: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        relay_url: Option<&'a str>,
    }
    serde_json::to_string(&Payload {
        pairing_id: &setup.pairing_id,
        relay_url: (setup.relay_url != DEFAULT_RELAY_URL).then_some(setup.relay_url.as_str()),
    })
    .expect("valid pairing payload")
}

fn response(status: StatusCode, content_type: &'static str, body: String) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header("content-type", content_type)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .body(Full::new(Bytes::from(body)))
        .expect("valid response")
}

fn matches_token_path(path: &str, token: &str) -> bool {
    path == format!("/pair/{token}")
}

fn open_in_browser(url: &str) {
    let mut cmd = if cfg!(target_os = "macos") {
        let mut c = Command::new("open");
        c.arg(url);
        c
    } else if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/C", "start", "", url]);
        c
    } else {
        let mut c = Command::new("xdg-open");
        c.arg(url);
        c
    };
    let _ = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_only_exact_token_path() {
        assert!(matches_token_path("/pair/token", "token"));
        assert!(!matches_token_path("/pair/other", "token"));
        assert!(!matches_token_path("/pair/token/", "token"));
        assert!(!matches_token_path("/pair/token/data", "token"));
        assert!(!matches_token_path("/", "token"));
    }

    fn setup_with_relay(relay_url: &str) -> Setup {
        Setup {
            token: "token".to_owned(),
            pairing_id: "adk1_test".to_owned(),
            relay_url: relay_url.to_owned(),
            ready: AtomicBool::new(false),
            installed: AtomicBool::new(false),
            paired: AtomicBool::new(false),
        }
    }

    #[test]
    fn payload_only_includes_a_custom_relay() {
        let default_payload: serde_json::Value =
            serde_json::from_str(&pairing_payload(&setup_with_relay(DEFAULT_RELAY_URL))).unwrap();
        assert_eq!(default_payload["pairingId"], "adk1_test");
        assert!(default_payload.get("relayUrl").is_none());

        let custom = "wss://relay.example.com/agentdeck/ws";
        let custom_payload: serde_json::Value =
            serde_json::from_str(&pairing_payload(&setup_with_relay(custom))).unwrap();
        assert_eq!(custom_payload["relayUrl"], custom);
    }

    #[test]
    fn tokens_are_url_safe_and_random() {
        let token = generate_token();
        assert!(token.len() >= 32);
        assert!(
            token
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        );
        assert_ne!(token, generate_token());
    }
}
