use std::{sync::Arc, time::Duration};

use agent_client_protocol::schema::v1::{
    ContentBlock, ImageContent, ResourceLink, SessionUpdate, TextContent,
};
use anyhow::Result;
use serde::Serialize;
use tokio::sync::oneshot;
use ts_rs::TS;

use crate::{peer::RpcErrorCode, render_skills::SkillSelection};

/// Sends a `(method, params)` notification to one client device.
pub type Notifier = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

/// Push callback used by unattended scheduled task runs when a permission
/// request or question is raised.
pub type TaskInputPush = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// A subscribed client peer receiving live events and prompt suggestions for a
/// session.
#[derive(Clone)]
pub struct SessionSubscriber {
    pub peer_id: u64,
    pub notifier: Notifier,
}

/// Authentication method advertised by an ACP agent in `initialize`, forwarded
/// to the client when authentication is required.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct AuthMethodInfo {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    /// Suggested shell command to sign in on the host, if advertised via ACP
    /// `terminal-auth` metadata.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub command: Option<String>,
    /// Optional client input required before calling `authenticate` (e.g.
    /// `"api_key"` when ACP `_meta["api-key"]` is advertised).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub input: Option<String>,
}

/// Session-level state change broadcast to all connected peers (running status,
/// completion, error, updated metadata).
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct SessionStateUpdate {
    pub agent: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_at: Option<String>,
    pub running: bool,
    #[serde(skip_serializing_if = "is_false")]
    #[ts(optional, as = "Option<bool>")]
    pub completed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<RpcErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub auth_methods: Option<Vec<AuthMethodInfo>>,
}

/// Global observer wired by `AgentService` to broadcast session lifecycle and
/// user-input events to all connected peers and trigger pushes.
pub trait SessionObserver: Send + Sync {
    fn on_state(&self, update: SessionStateUpdate);
    fn on_user_input(
        &self,
        input: &UserInput,
        originator_peer_id: Option<u64>,
        task_push: Option<&TaskInputPush>,
    );
    fn on_user_input_resolved(&self, agent: &str, session_id: &str, request_id: &str);
    fn on_session_ended(&self, agent: &str, session_id: &str);
    fn on_session_recycled(&self, agent: &str, session_id: &str);
    fn on_session_deleted(&self, agent: &str, session_id: &str);
    fn on_session_unread(&self, agent: &str, session_id: &str, unread: bool);
}

/// A request waiting for the user, sent to devices as the `method`
/// notification. `params` carry `agent`, `sessionId` and `requestId`.
#[derive(Debug, Clone)]
pub enum UserInput {
    Permission(serde_json::Value),
    Elicitation(serde_json::Value),
}

/// Listed as `{ method, params }`, the shape of the notification.
impl Serialize for UserInput {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serde_json::json!({ "method": self.method(), "params": self.params() })
            .serialize(serializer)
    }
}

impl UserInput {
    pub fn method(&self) -> &'static str {
        match self {
            Self::Permission(_) => "agent_permission_request",
            Self::Elicitation(_) => "agent_elicitation_request",
        }
    }

    pub fn params(&self) -> &serde_json::Value {
        match self {
            Self::Permission(params) | Self::Elicitation(params) => params,
        }
    }

    pub(super) fn params_mut(&mut self) -> &mut serde_json::Value {
        match self {
            Self::Permission(params) | Self::Elicitation(params) => params,
        }
    }
}

/// Client-specific setup sent with `session/new` / `session/load`.
#[derive(Clone, Default)]
pub struct SessionContext {
    pub system_prompt: Option<String>,
    pub skills: SkillSelection,
    /// Permission requests and questions unanswered for this long are refused
    /// (unattended runs); without it they wait until the turn ends.
    pub input_timeout: Option<Duration>,
    /// Automatically approve permission requests with their allow option
    /// (unattended runs).
    pub auto_approve: bool,
    /// Push callback for unattended scheduled task runs when a permission
    /// request or question is raised.
    pub task_push: Option<TaskInputPush>,
}

/// Snapshot returned after creating a fresh ACP session actor.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct CreatedSession {
    pub agent: String,
    pub session_id: String,
    pub epoch: String,
    pub seq: u64,
    /// Human-readable title reported while creating/loading the session.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// ISO timestamp reported while creating/loading the session.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_at: Option<String>,
    /// Modes the agent supports for this session (for `set_mode`).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "unknown")]
    pub modes: Option<serde_json::Value>,
    /// Config options the agent supports for this session (for
    /// `set_config_option`).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "unknown")]
    pub config_options: Option<serde_json::Value>,
    /// Whether the agent advertised native mid-turn `_session/steering`.
    pub steering_supported: bool,
}

/// Snapshot + coalesced event replay returned by idempotent `open_session`.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct OpenedSession {
    pub agent: String,
    pub session_id: String,
    pub epoch: String,
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "unknown")]
    pub modes: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "unknown")]
    pub config_options: Option<serde_json::Value>,
    pub steering_supported: bool,
    pub running: bool,
    #[ts(type = "Array<unknown>")]
    pub user_inputs: Vec<UserInput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub suggestion: Option<String>,
    #[serde(skip)]
    #[ts(skip)]
    pub events: Vec<SequencedEvent>,
    pub full_replay: bool,
    pub fresh_load: bool,
}

/// Summary of an active running session returned by `active_sessions`.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct ActiveSessionInfo {
    pub agent: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_at: Option<String>,
}

/// Metadata for a newly forked session returned by `fork_session`.
#[derive(Debug, Clone)]
pub struct ForkedSession {
    pub session_id: String,
    pub title: Option<String>,
    pub updated_at: String,
}

/// What a starting agent is doing, reported to clients waiting on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub enum AgentStatus {
    /// Downloading the managed binary.
    Installing,
    /// Launching the process and initializing ACP; `npx` / `uvx` download in
    /// this step.
    Starting,
}

/// Extra content sent along with a prompt.
#[derive(Clone)]
pub enum Attachment {
    /// Plain text, e.g. the contents of an attached text file.
    Text { text: String },
    /// Base64-encoded image (`data` without the data URL prefix).
    Image { data: String, mime_type: String },
    /// Resource the agent reads itself, e.g. a `file://` path on the host.
    Resource {
        uri: String,
        name: String,
        mime_type: Option<String>,
    },
}

impl Attachment {
    pub(super) fn into_content_block(self) -> ContentBlock {
        match self {
            Attachment::Text { text } => ContentBlock::Text(TextContent::new(text)),
            Attachment::Image { data, mime_type } => {
                ContentBlock::Image(ImageContent::new(data, mime_type))
            }
            Attachment::Resource {
                uri,
                name,
                mime_type,
            } => {
                let mut link = ResourceLink::new(name, uri);
                if let Some(mime_type) = mime_type {
                    link = link.mime_type(mime_type);
                }
                ContentBlock::ResourceLink(link)
            }
        }
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// A sequenced event stored in `SessionActor`'s authoritative event buffer and
/// delivered to subscribed clients.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct SequencedEvent {
    pub seq: u64,
    #[serde(flatten)]
    pub event: AgentEvent,
}

/// `agent_session_event` notification payload.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct SessionEventNotification {
    pub agent: String,
    pub session_id: String,
    pub epoch: String,
    pub event: SequencedEvent,
}

/// `agent_prompt_suggestion` notification payload.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct PromptSuggestion {
    pub agent: String,
    pub session_id: String,
    pub suggestion: String,
}

/// `agent_user_input_resolved` notification payload.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct UserInputResolvedNotification {
    pub agent: String,
    pub session_id: String,
    pub request_id: String,
}

/// Session events stored in the actor's log and forwarded to subscribers.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(tag = "event", rename_all = "snake_case")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub enum AgentEvent {
    SessionUpdate {
        #[ts(type = "Record<string, unknown>")]
        update: serde_json::Value,
        #[serde(rename = "childSessionId", skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        child_session_id: Option<String>,
    },
    TurnStarted,
    TurnEnded {
        #[serde(rename = "stopReason", skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "string")]
        stop_reason: Option<serde_json::Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        code: Option<RpcErrorCode>,
        #[serde(rename = "authMethods", skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        auth_methods: Option<Vec<AuthMethodInfo>>,
    },
}

/// Parameters for starting a prompt turn on an active session.
pub struct PromptOptions {
    pub prompt: String,
    pub attachments: Vec<Attachment>,
    pub voice_chat: bool,
    pub client_message_id: Option<String>,
    pub timeout_secs: u64,
    pub originator_peer_id: Option<u64>,
    pub subscriber: Option<SessionSubscriber>,
}

/// Outcome of a prompt turn once it settles.
pub struct PromptCompletion {
    pub result: Result<String>,
    pub cancelled: bool,
}

/// Handle returned immediately by `start_prompt`; `completion` resolves when
/// the turn finishes (used by `Tasks` and push notification delivery).
pub struct PromptHandle {
    pub completion: oneshot::Receiver<PromptCompletion>,
}

/// A session update of a subagent session, routed to its root session.
pub(super) struct ChildUpdate {
    pub(super) session_id: String,
    pub(super) update: SessionUpdate,
}

/// Error code for ACP errors that the client handles specially.
pub(crate) fn acp_error_code(err: &agent_client_protocol::Error) -> Option<RpcErrorCode> {
    // Quota and rate-limit failures are agent business errors: the ACP code is
    // generic and the agent puts its own payload in the message. Match that
    // wording for now.
    // TODO: classify agent business errors with a decision model.
    if is_quota_error(&err.to_string()) {
        return Some(RpcErrorCode::QuotaExceeded);
    }
    match err.code {
        agent_client_protocol::ErrorCode::AuthRequired => Some(RpcErrorCode::AuthRequired),
        // The agent no longer has the session (restarted, reinstalled or
        // cleared its store), so it cannot be loaded or prompted again.
        agent_client_protocol::ErrorCode::ResourceNotFound => Some(RpcErrorCode::SessionNotFound),
        _ => None,
    }
}

/// Wording agents use for their own quota and rate-limit failures.
const QUOTA_KEYWORDS: &[&str] = &[
    "quota",
    "pricing",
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
pub(super) fn is_quota_error(message: &str) -> bool {
    let message = message.to_lowercase();
    QUOTA_KEYWORDS
        .iter()
        .any(|keyword| message.contains(keyword))
        // A bare `429` only counts as a whole number, so ids and codes that
        // merely contain those digits don't match.
        || message
            .split(|c: char| !c.is_ascii_digit())
            .any(|token| token == "429")
}

/// Error code extracted from an `anyhow::Error` chain.
pub(crate) fn anyhow_error_code(err: &anyhow::Error) -> Option<RpcErrorCode> {
    err.chain()
        .filter_map(|cause| cause.downcast_ref::<agent_client_protocol::Error>())
        .find_map(acp_error_code)
}
