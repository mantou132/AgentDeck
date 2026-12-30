use std::{collections::HashMap, sync::OnceLock, time::Duration};

use serde::Deserialize;
use serde_json::json;

use crate::peer::RpcErrorCode;

const DEFAULT_DECIDER_URL: &str = "https://decider.709922234.workers.dev/";
const DEFAULT_DECIDER_MODEL: &str = "clef-flash";
const DECIDER_TIMEOUT: Duration = Duration::from_secs(2);
const DECISION_PROBABILITY_THRESHOLD: f64 = 0.8;
const MAX_MESSAGE_CHARS: usize = 1000;

#[derive(Deserialize)]
struct DecisionResponse {
    #[serde(default)]
    answers: HashMap<String, DecisionAnswer>,
}

#[derive(Deserialize)]
struct DecisionAnswer {
    #[serde(rename = "type")]
    kind: Option<String>,
    choice: Option<String>,
    #[serde(default)]
    probabilities: HashMap<String, f64>,
    confidence: Option<f64>,
}

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(DECIDER_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn decider_endpoint() -> Option<(String, String)> {
    let url = match std::env::var("AGENTDECK_DECIDER_URL") {
        Ok(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || matches!(
                    trimmed.to_ascii_lowercase().as_str(),
                    "off" | "0" | "false" | "disabled"
                )
            {
                return None;
            }
            trimmed.to_owned()
        }
        Err(_) => {
            if cfg!(test) {
                return None;
            }
            DEFAULT_DECIDER_URL.to_owned()
        }
    };
    let model = std::env::var("AGENTDECK_DECIDER_MODEL")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_DECIDER_MODEL.to_owned());
    Some((url, model))
}

/// Classifies an ACP error into a client-actionable [`RpcErrorCode`].
///
/// Unambiguous protocol/quota errors take the local 0ms fast path. Ambiguous
/// business errors are sent to the Clef decision endpoint (which handles
/// cross-client caching) with a short timeout and fall back to
/// [`acp_error_code`] if unavailable or low-confidence.
pub(crate) async fn classify_acp_error(
    agent: &str,
    err: &agent_client_protocol::Error,
) -> Option<RpcErrorCode> {
    let raw_message = err.to_string();
    if is_quota_error(&raw_message) {
        return Some(RpcErrorCode::QuotaExceeded);
    }
    if err.code == agent_client_protocol::ErrorCode::AUTH_REQUIRED {
        return Some(RpcErrorCode::AuthRequired);
    }

    let Some((url, model)) = decider_endpoint() else {
        return acp_error_code(err);
    };

    let acp_code = format!("{:?}", err.code);
    let sanitized = sanitize_error_message(&raw_message);

    let remote = match query_decider(&url, &model, agent, &acp_code, &sanitized).await {
        Ok(code) => code,
        Err(reason) => {
            tracing::debug!(
                agent,
                %reason,
                "Decision model error classification failed; falling back to local rules"
            );
            None
        }
    };

    remote.or_else(|| acp_error_code(err))
}

/// Async counterpart of [`anyhow_error_code`] that uses the decision
/// model when an [`agent_client_protocol::Error`] appears in the error chain.
pub(crate) async fn classify_anyhow_error(
    agent: &str,
    err: &anyhow::Error,
) -> Option<RpcErrorCode> {
    let acp_err = err
        .chain()
        .find_map(|cause| cause.downcast_ref::<agent_client_protocol::Error>())?;
    classify_acp_error(agent, acp_err).await
}

/// Local fallback rules for ACP errors (used directly on the fast path and
/// when the remote decision model is unavailable).
pub(crate) fn acp_error_code(err: &agent_client_protocol::Error) -> Option<RpcErrorCode> {
    if is_quota_error(&err.to_string()) {
        return Some(RpcErrorCode::QuotaExceeded);
    }
    match err.code {
        agent_client_protocol::ErrorCode::AUTH_REQUIRED => Some(RpcErrorCode::AuthRequired),
        // The agent no longer has the session (restarted, reinstalled or
        // cleared its store), so it cannot be loaded or prompted again.
        agent_client_protocol::ErrorCode::RESOURCE_NOT_FOUND => Some(RpcErrorCode::SessionNotFound),
        _ => None,
    }
}

/// Wording agents use for their own quota and rate-limit failures.
const QUOTA_KEYWORDS: &[&str] = &[
    "quota",
    "rate limit",
    "ratelimit",
    "too many requests",
    "usage limit",
    "credit balance",
    "insufficient credit",
    "余额不足",
    "额度",
    "限额",
    "配额",
];

/// `message` is the error's display form, which includes the agent's JSON
/// payload after the message text.
fn is_quota_error(message: &str) -> bool {
    let message = message.to_lowercase();
    QUOTA_KEYWORDS
        .iter()
        .any(|keyword| message.contains(keyword))
        // A bare `429` only counts as a whole number, so ids and codes that
        // merely contain those digits don't match.
        || message
            .split(|ch: char| !ch.is_ascii_digit())
            .any(|token| token == "429")
}

/// Error code extracted from an `anyhow::Error` chain using local rules only.
#[cfg(test)]
pub(crate) fn anyhow_error_code(err: &anyhow::Error) -> Option<RpcErrorCode> {
    err.chain()
        .filter_map(|cause| cause.downcast_ref::<agent_client_protocol::Error>())
        .find_map(acp_error_code)
}

async fn query_decider(
    url: &str,
    model: &str,
    agent: &str,
    acp_code: &str,
    message: &str,
) -> Result<Option<RpcErrorCode>, String> {
    let payload = json!({
        "model": model,
        "state": {
            "agent": agent,
            "acp_code": acp_code,
            "message": message,
        },
        "questions": {
            "error_kind": {
                "type": "choice",
                "instructions": "Classify this ACP coding agent error into the user-actionable category that best matches the root cause.",
                "criteria": {
                    "auth_required": "Authentication failed, login expired, missing or invalid API key or OAuth token, unauthorized (401/403).",
                    "quota_exceeded": "Rate limited (429), usage/quota limit reached, insufficient credit or balance, billing or pricing plan error.",
                    "session_not_found": "The requested session or thread ID does not exist, expired, or was cleared from the agent store.",
                    "other": "Network timeout, internal bug, tool execution failure, invalid parameters, or any other non-actionable error."
                }
            }
        }
    });

    let response = http_client()
        .post(url)
        .timeout(DECIDER_TIMEOUT)
        .json(&payload)
        .send()
        .await
        .map_err(|err| err.to_string())?;

    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }

    let body: DecisionResponse = response.json().await.map_err(|err| err.to_string())?;
    Ok(parse_decision(&body))
}

fn parse_decision(response: &DecisionResponse) -> Option<RpcErrorCode> {
    let answer = response.answers.get("error_kind")?;
    if answer.kind.as_deref() != Some("choice") {
        return None;
    }
    let choice = answer.choice.as_deref()?;
    let score = answer
        .probabilities
        .get(choice)
        .copied()
        .or(answer.confidence)
        .unwrap_or(0.0);
    if score < DECISION_PROBABILITY_THRESHOLD {
        return None;
    }
    match choice {
        "auth_required" => Some(RpcErrorCode::AuthRequired),
        "quota_exceeded" => Some(RpcErrorCode::QuotaExceeded),
        "session_not_found" => Some(RpcErrorCode::SessionNotFound),
        _ => None,
    }
}

fn sanitize_error_message(input: &str) -> String {
    let redacted = redact_tokens(input);
    let normalized = normalize_dynamic_ids(&redacted);
    normalized.chars().take(MAX_MESSAGE_CHARS).collect()
}

fn redact_tokens(input: &str) -> String {
    let mut out = input.to_owned();
    for prefix in ["Bearer ", "bearer ", "sk-", "gho_", "ghp_", "adk1_"] {
        out = redact_prefix(&out, prefix);
    }
    out
}

fn redact_prefix(text: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(idx) = rest.find(prefix) {
        out.push_str(&rest[..idx]);
        let after = &rest[idx + prefix.len()..];
        let token_len = after
            .bytes()
            .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.'))
            .count();
        if token_len >= 8 {
            out.push_str(prefix);
            out.push_str("<redacted>");
            rest = &after[token_len..];
        } else {
            out.push_str(prefix);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

/// Replaces per-request dynamic identifiers (UUIDs, prefixed request/session
/// IDs, and long hex/numeric tokens) with `<id>` so identical errors share the
/// same server-side cache key.
fn normalize_dynamic_ids(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while !rest.is_empty() {
        let token_len = rest
            .bytes()
            .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_'))
            .count();
        if token_len == 0 {
            let mut chars = rest.chars();
            if let Some(ch) = chars.next() {
                out.push(ch);
                rest = chars.as_str();
            }
            continue;
        }
        let token = &rest[..token_len];
        if is_dynamic_id(token) {
            out.push_str("<id>");
        } else {
            out.push_str(token);
        }
        rest = &rest[token_len..];
    }
    out
}

fn is_dynamic_id(token: &str) -> bool {
    if is_uuid(token) {
        return true;
    }
    for prefix in [
        "req_",
        "sess_",
        "ses_",
        "msg_",
        "call_",
        "run_",
        "trace_",
        "resp_",
        "chatcmpl-",
    ] {
        if let Some(suffix) = token.strip_prefix(prefix)
            && suffix.len() >= 6
        {
            return true;
        }
    }
    token.len() >= 8
        && token.bytes().all(|byte| byte.is_ascii_hexdigit())
        && token.bytes().any(|byte| byte.is_ascii_digit())
}

fn is_uuid(token: &str) -> bool {
    let bytes = token.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(idx, byte)| {
        if matches!(idx, 8 | 13 | 18 | 23) {
            *byte == b'-'
        } else {
            byte.is_ascii_hexdigit()
        }
    })
}

#[cfg(test)]
mod tests {
    use std::convert::Infallible;

    use http_body_util::Full;
    use hyper::{
        Response, StatusCode,
        body::{Bytes, Incoming},
        server::conn::http1,
        service::service_fn,
    };
    use hyper_util::rt::TokioIo;
    use tokio::net::TcpListener;

    use super::*;

    #[test]
    fn quota_business_errors_are_detected_by_wording() {
        for message in [
            "Quota exceeded: 429 额度已用尽，请访问以下链接购买加量包",
            // The agent's JSON payload follows the message in the display form.
            "Internal error: {\n  \"statusCode\": 429,\n  \"category\": \"quota\"\n}",
            "Rate limit reached for requests",
            "429 Too Many Requests",
            "Your credit balance is too low to access the API",
            "请求过于频繁，请稍后重试（配额已用尽）",
        ] {
            assert!(is_quota_error(message), "{message}");
        }
        for message in [
            "Internal error",
            "Session 01a262429f27 not found",
            "context length limit exceeded",
            "4290 tokens remain",
        ] {
            assert!(!is_quota_error(message), "{message}");
        }
    }

    #[test]
    fn parse_decision_respects_threshold_and_categories() {
        let high: DecisionResponse = serde_json::from_value(json!({
            "answers": {
                "error_kind": {
                    "type": "choice",
                    "choice": "quota_exceeded",
                    "probabilities": {
                        "auth_required": 0.02,
                        "quota_exceeded": 0.91,
                        "session_not_found": 0.03,
                        "other": 0.04
                    }
                }
            }
        }))
        .unwrap();
        assert_eq!(parse_decision(&high), Some(RpcErrorCode::QuotaExceeded));

        let low: DecisionResponse = serde_json::from_value(json!({
            "answers": {
                "error_kind": {
                    "type": "choice",
                    "choice": "auth_required",
                    "probabilities": {
                        "auth_required": 0.55,
                        "other": 0.45
                    }
                }
            }
        }))
        .unwrap();
        assert_eq!(parse_decision(&low), None);

        let other: DecisionResponse = serde_json::from_value(json!({
            "answers": {
                "error_kind": {
                    "type": "choice",
                    "choice": "other",
                    "probabilities": {
                        "other": 0.97
                    }
                }
            }
        }))
        .unwrap();
        assert_eq!(parse_decision(&other), None);
    }

    #[test]
    fn sanitize_redacts_tokens_normalizes_ids_and_truncates() {
        let input = "HTTP 401 req_9f8a2b1c session 550e8400-e29b-41d4-a716-446655440000 at \
                     1766159200123 id 01a262429f27 Bearer abcdef1234567890 key sk-proj1234567890";
        let sanitized = sanitize_error_message(input);
        assert_eq!(
            sanitized,
            "HTTP 401 <id> session <id> at <id> id <id> Bearer <redacted> key sk-<redacted>"
        );

        let long = "x".repeat(MAX_MESSAGE_CHARS + 50);
        assert_eq!(
            sanitize_error_message(&long).chars().count(),
            MAX_MESSAGE_CHARS
        );
    }

    #[tokio::test]
    async fn query_decider_parses_mock_server_and_handles_http_errors() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for (status, body) in [
                (
                    StatusCode::OK,
                    json!({
                        "answers": {
                            "error_kind": {
                                "type": "choice",
                                "choice": "auth_required",
                                "probabilities": {
                                    "auth_required": 0.95,
                                    "other": 0.05
                                }
                            }
                        }
                    })
                    .to_string(),
                ),
                (
                    StatusCode::BAD_GATEWAY,
                    r#"{"error":"upstream"}"#.to_owned(),
                ),
            ] {
                let (stream, _) = listener.accept().await.unwrap();
                let io = TokioIo::new(stream);
                let payload = body.clone();
                let _ = http1::Builder::new()
                    .keep_alive(false)
                    .serve_connection(
                        io,
                        service_fn(move |_req: hyper::Request<Incoming>| {
                            let payload = payload.clone();
                            async move {
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(status)
                                        .header("content-type", "application/json")
                                        .header("connection", "close")
                                        .body(Full::new(Bytes::from(payload)))
                                        .unwrap(),
                                )
                            }
                        }),
                    )
                    .await;
            }
        });

        let url = format!("http://{addr}/");
        let ok = query_decider(
            &url,
            "clef-flash",
            "codex",
            "InternalError",
            "invalid token",
        )
        .await
        .unwrap();
        assert_eq!(ok, Some(RpcErrorCode::AuthRequired));

        let err = query_decider(
            &url,
            "clef-flash",
            "codex",
            "InternalError",
            "upstream fail",
        )
        .await;
        assert!(err.is_err());

        server.await.unwrap();
    }
}
