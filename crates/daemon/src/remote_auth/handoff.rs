//! Generic URL / Device Code extraction and browser-vs-phone routing for
//! remote authorization flows.

use tokio_util::sync::CancellationToken;

use crate::screen_capture::open_browser_tab;

/// Routing decision for a captured authorization URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthHandoff {
    /// Opened in the host browser via `browser4agent`; stream `target`
    /// (`browser:<tab_id>`) to the mobile client.
    Browser {
        tab_id: i64,
        target: String,
        url: String,
    },
    /// Non-localhost URL that can be opened directly in the mobile client's
    /// browser.
    Url { url: String },
    /// Localhost callback required on the host machine, but `browser4agent` is
    /// unavailable or failed to open a tab.
    Unavailable { url: String },
}

/// Routes a captured authorization URL to either the host browser
/// (`browser4agent` live-screen) when it depends on a localhost callback, or
/// directly to the mobile client's browser otherwise.
///
/// Returns `None` if `cancel` fires while waiting for `browser4agent`.
pub async fn route_auth_url(
    url: String,
    allow_browser: bool,
    cancel: &CancellationToken,
) -> Option<AuthHandoff> {
    if !url_needs_host_localhost(&url) {
        return Some(AuthHandoff::Url { url });
    }
    if !allow_browser {
        return Some(AuthHandoff::Unavailable { url });
    }
    let tab_id = tokio::select! {
        _ = cancel.cancelled() => return None,
        id = open_browser_tab(&url) => id,
    };
    match tab_id {
        Some(tab_id) => Some(AuthHandoff::Browser {
            tab_id,
            target: format!("browser:{tab_id}"),
            url,
        }),
        None => Some(AuthHandoff::Unavailable { url }),
    }
}

/// Strips ANSI CSI (`\x1b[...m`) and OSC (`\x1b]...BEL/ST`) escape sequences so
/// URLs and device codes printed with terminal styling parse cleanly.
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.peek() == Some(&'\\')) {
                            if c == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else {
            out.push(ch);
        }
    }
    out
}

pub fn is_localhost_url_host(url: &str) -> bool {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or("");
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    host.eq_ignore_ascii_case("localhost")
        || host.starts_with("localhost:")
        || host == "127.0.0.1"
        || host.starts_with("127.0.0.1:")
        || host == "[::1]"
        || host.starts_with("[::1]:")
}

fn percent_decode_ascii(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Whether `url` relies on a localhost callback on the host machine (e.g.
/// `redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback`), so it must be
/// opened in the host browser (`browser4agent`) rather than the phone browser.
pub fn url_needs_host_localhost(url: &str) -> bool {
    let decoded = percent_decode_ascii(url).to_ascii_lowercase();
    decoded.contains("://localhost")
        || decoded.contains("://127.0.0.1")
        || decoded.contains("://[::1]")
}

/// Extracts the first non-localhost HTTP(S) authorization URL from CLI output.
pub fn extract_auth_url(text: &str) -> Option<String> {
    let clean = strip_ansi(text);
    clean
        .split_whitespace()
        .map(|token| {
            token.trim_matches(|ch: char| {
                matches!(
                    ch,
                    '"' | '\'' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | '.' | ';'
                )
            })
        })
        .find(|token| {
            (token.starts_with("https://") || token.starts_with("http://"))
                && !is_localhost_url_host(token)
        })
        .map(str::to_string)
}

/// Extracts a non-localhost Device Code verification `(url, code)` pair from
/// CLI output (e.g. `https://github.com/login/device` + `ABCD-1234`), so the
/// user can complete authorization directly in their phone's browser.
pub fn extract_device_code(text: &str) -> Option<(String, String)> {
    let clean = strip_ansi(text);
    let url = extract_auth_url(&clean)?;
    if url_needs_host_localhost(&url) {
        return None;
    }

    let code = clean
        .split_whitespace()
        .map(|token| {
            token.trim_matches(|ch: char| {
                matches!(
                    ch,
                    '"' | '\'' | '(' | ')' | '[' | ']' | ':' | ',' | '.' | '`' | '*'
                )
            })
        })
        .find(|token| is_device_code(token))?
        .to_string();

    Some((url, code))
}

fn is_device_code(token: &str) -> bool {
    let parts: Vec<&str> = token.split('-').collect();
    if !(2..=3).contains(&parts.len()) {
        return false;
    }
    let has_upper_or_digit = parts.iter().all(|part| {
        (3..=5).contains(&part.len())
            && part
                .chars()
                .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit())
    });
    has_upper_or_digit && token.chars().any(|ch| ch.is_ascii_uppercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_device_code_and_ignores_localhost_urls() {
        let output = "Open https://github.com/login/device and enter code ABCD-1234 to continue.";
        assert_eq!(
            extract_device_code(output),
            Some((
                "https://github.com/login/device".to_string(),
                "ABCD-1234".to_string()
            ))
        );

        let local_only = "Visit http://localhost:1455/auth/callback with code ABCD-1234";
        assert_eq!(extract_device_code(local_only), None);
    }

    #[test]
    fn extracts_auth_url_and_classifies_localhost_callbacks() {
        let claude = "\x1b[36mhttps://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback\x1b[0m";
        let url = extract_auth_url(claude).unwrap();
        assert_eq!(
            url,
            "https://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback"
        );
        assert!(url_needs_host_localhost(&url));

        let cursor = "Open https://cursor.com/loginDeepControl?challenge=xyz to sign in.";
        let cursor_url = extract_auth_url(cursor).unwrap();
        assert_eq!(
            cursor_url,
            "https://cursor.com/loginDeepControl?challenge=xyz"
        );
        assert!(!url_needs_host_localhost(&cursor_url));

        let bare_local = "Callback listening on http://127.0.0.1:8080/callback";
        assert_eq!(extract_auth_url(bare_local), None);
    }

    #[tokio::test]
    async fn routes_non_localhost_to_phone_and_unavailable_localhost_without_browser() {
        let cancel = CancellationToken::new();
        let phone = route_auth_url(
            "https://cursor.com/loginDeepControl?challenge=xyz".to_string(),
            false,
            &cancel,
        )
        .await;
        assert_eq!(
            phone,
            Some(AuthHandoff::Url {
                url: "https://cursor.com/loginDeepControl?challenge=xyz".to_string()
            })
        );

        let local = route_auth_url(
            "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback"
                .to_string(),
            false,
            &cancel,
        )
        .await;
        assert_eq!(
            local,
            Some(AuthHandoff::Unavailable {
                url: "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback"
                    .to_string()
            })
        );
    }
}
