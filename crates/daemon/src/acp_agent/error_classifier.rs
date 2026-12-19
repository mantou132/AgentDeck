use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::json;

use super::{acp_error_code, is_quota_error};
use crate::peer::RpcErrorCode;

const DEFAULT_DECIDER_URL: &str = "https://decider.709922234.workers.dev/";
const DEFAULT_DECIDER_MODEL: &str = "clef-flash";
const DECIDER_TIMEOUT: Duration = Duration::from_secs(2);
const DECISION_PROBABILITY_THRESHOLD: f64 = 0.8;
const MAX_MESSAGE_CHARS: usize = 1000;
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const CACHE_MAX_ENTRIES: usize = 64;

#[derive(Hash, PartialEq, Eq)]
struct CacheKey {
    agent: String,
    acp_code: String,
    message: String,
}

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

fn decision_cache() -> &'static Mutex<HashMap<CacheKey, (Instant, Option<RpcErrorCode>)>> {
    static CACHE: OnceLock<Mutex<HashMap<CacheKey, (Instant, Option<RpcErrorCode>)>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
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
/// business errors are sent to the Clef decision endpoint with a short timeout
/// and fall back to [`acp_error_code`] if unavailable or low-confidence.
pub(crate) async fn classify_acp_error(
    agent: &str,
    err: &agent_client_protocol::Error,
) -> Option<RpcErrorCode> {
    let raw_message = err.to_string();
    if is_quota_error(&raw_message) {
        return Some(RpcErrorCode::QuotaExceeded);
    }
    if err.code == agent_client_protocol::ErrorCode::AuthRequired {
        return Some(RpcErrorCode::AuthRequired);
    }

    let Some((url, model)) = decider_endpoint() else {
        return acp_error_code(err);
    };

    let acp_code = format!("{:?}", err.code);
    let sanitized = sanitize_error_message(&raw_message);
    let key = CacheKey {
        agent: agent.to_owned(),
        acp_code: acp_code.clone(),
        message: sanitized.clone(),
    };

    if let Some(cached) = cache_get(&key) {
        return cached.or_else(|| acp_error_code(err));
    }

    let remote = match query_decider(&url, &model, agent, &acp_code, &sanitized).await {
        Ok(code) => {
            cache_put(key, code);
            code
        }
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

/// Async counterpart of [`super::anyhow_error_code`] that uses the decision
/// model when an [`agent_client_protocol::Error`] appears in the error chain.
pub(crate) async fn classify_anyhow_error(
    agent: &str,
    err: &anyhow::Error,
) -> Option<RpcErrorCode> {
    for cause in err.chain() {
        if let Some(acp_err) = cause.downcast_ref::<agent_client_protocol::Error>() {
            return classify_acp_error(agent, acp_err).await;
        }
    }
    None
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

fn cache_get(key: &CacheKey) -> Option<Option<RpcErrorCode>> {
    let mut cache = decision_cache().lock().ok()?;
    let (inserted, value) = cache.get(key)?;
    if inserted.elapsed() <= CACHE_TTL {
        return Some(*value);
    }
    cache.remove(key);
    None
}

fn cache_put(key: CacheKey, value: Option<RpcErrorCode>) {
    if let Ok(mut cache) = decision_cache().lock() {
        if cache.len() >= CACHE_MAX_ENTRIES {
            cache.retain(|_, (inserted, _)| inserted.elapsed() <= CACHE_TTL);
            if cache.len() >= CACHE_MAX_ENTRIES {
                cache.clear();
            }
        }
        cache.insert(key, (Instant::now(), value));
    }
}

fn sanitize_error_message(input: &str) -> String {
    let redacted = redact_tokens(input);
    redacted.chars().take(MAX_MESSAGE_CHARS).collect()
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
            .take_while(|byte| {
                byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.')
            })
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
    fn sanitize_redacts_tokens_and_truncates() {
        let input = "HTTP 401 with Bearer abcdef1234567890 and key sk-proj1234567890";
        let sanitized = sanitize_error_message(input);
        assert!(sanitized.contains("Bearer <redacted>"));
        assert!(sanitized.contains("sk-<redacted>"));
        assert!(!sanitized.contains("abcdef1234567890"));
        assert!(!sanitized.contains("proj1234567890"));

        let long = "x".repeat(MAX_MESSAGE_CHARS + 50);
        assert_eq!(sanitize_error_message(&long).chars().count(), MAX_MESSAGE_CHARS);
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
                (StatusCode::BAD_GATEWAY, r#"{"error":"upstream"}"#.to_owned()),
            ] {
                let (stream, _) = listener.accept().await.unwrap();
                let io = TokioIo::new(stream);
                let payload = body.clone();
                let _ = http1::Builder::new()
                    .serve_connection(
                        io,
                        service_fn(move |_req: hyper::Request<Incoming>| {
                            let payload = payload.clone();
                            async move {
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(status)
                                        .header("content-type", "application/json")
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
        let ok = query_decider(&url, "clef-flash", "codex", "InternalError", "invalid token")
            .await
            .unwrap();
        assert_eq!(ok, Some(RpcErrorCode::AuthRequired));

        let err = query_decider(&url, "clef-flash", "codex", "InternalError", "upstream fail")
            .await;
        assert!(err.is_err());

        server.await.unwrap();
    }
}
