// Generated from portal/server/contracts.ts by bun run contracts. Do not edit.
use crate::wire::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Acknowledged {
    pub ok: True,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentBuild {
    pub version: String,
    pub build: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub queued: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub retiring: Option<Vec<RetiringSlot>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ApiError {
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub origin: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ApprovalParams {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub command: Option<String>,
    pub choices: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ArchiveSession {
    pub archived: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ArchivedSession {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub started_at: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default, Eq)]
pub struct ChatGroup {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "nullable_nonempty")]
    pub lead_session: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ChatStatus {
    #[serde(rename = "working")]
    Working,
    #[serde(rename = "needs you")]
    NeedsYou,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "failed")]
    Failed,
}

impl ChatStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::NeedsYou => "needs you",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ClarifyParams {
    pub questions: Vec<ClarifyQuestion>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ClarifyQuestion {
    #[serde(deserialize_with = "nonempty")]
    pub qid: String,
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub choices: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Completed {
    pub status: Completion,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum Completion {
    #[serde(rename = "complete")]
    Complete,
    #[serde(rename = "error")]
    Error,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CreatedSession {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "status")]
pub enum Delivery {
    #[serde(rename = "queued")]
    Queued {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        timestamp: f64,
    },
    #[serde(rename = "started")]
    Started {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        timestamp: Option<f64>,
    },
    #[serde(rename = "stopped")]
    Stopped,
    #[serde(rename = "sent")]
    Sent,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct EventError {
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind")]
pub enum Frame {
    #[serde(rename = "event")]
    Event(SessionEvent),
    #[serde(rename = "status")]
    Status {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        #[serde(deserialize_with = "required")]
        status: Option<ChatStatus>,
        unread: bool,
    },
    #[serde(rename = "sticker")]
    Sticker {
        mood: Mood,
        #[serde(deserialize_with = "integer")]
        working: i64,
        #[serde(deserialize_with = "integer")]
        finished: i64,
    },
    #[serde(rename = "alert")]
    Alert {
        title: String,
        body: String,
        #[serde(deserialize_with = "nonempty")]
        session: String,
    },
    #[serde(rename = "request")]
    Request {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        request: PortalRequest,
    },
    #[serde(rename = "request.closed")]
    RequestClosed {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        #[serde(deserialize_with = "nonempty")]
        id: String,
    },
    #[serde(rename = "sessions.changed")]
    SessionsChanged,
    #[serde(rename = "secrets.changed")]
    SecretsChanged,
    #[serde(rename = "providers.changed")]
    ProvidersChanged,
    #[serde(rename = "mcp.changed")]
    McpChanged,
    #[serde(rename = "prs.changed")]
    PrsChanged,
    #[serde(rename = "model.changed")]
    ModelChanged {
        #[serde(deserialize_with = "nonempty")]
        session: String,
    },
    #[serde(rename = "session.moved")]
    SessionMoved {
        #[serde(deserialize_with = "nonempty")]
        from: String,
        #[serde(deserialize_with = "nonempty")]
        to: String,
    },
    #[serde(rename = "profile.changed")]
    ProfileChanged {
        profile: String,
    },
    #[serde(rename = "hub.connected")]
    HubConnected {
        #[serde(deserialize_with = "required")]
        hermes: Option<AgentBuild>,
    },
    #[serde(rename = "hub.disconnected")]
    HubDisconnected,
    #[serde(rename = "status.synced")]
    StatusSynced,
    #[serde(rename = "agent.build")]
    AgentBuild {
        hermes: AgentBuild,
    },
    #[serde(rename = "location.request")]
    LocationRequest,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum GroupStatus {
    #[serde(rename = "needs_you")]
    NeedsYou,
    #[serde(rename = "working")]
    Working,
    #[serde(rename = "waiting")]
    Waiting,
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "done")]
    Done,
}

impl GroupStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NeedsYou => "needs_you",
            Self::Working => "working",
            Self::Waiting => "waiting",
            Self::Idle => "idle",
            Self::Done => "done",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "role")]
pub enum HistoryMessage {
    #[serde(rename = "user")]
    User {
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        timestamp: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        images: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        steered: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        sender: Option<Sender>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        origin: Option<Origin>,
    },
    #[serde(rename = "assistant")]
    Assistant {
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        timestamp: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        reasoning: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        post: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        ended: Option<bool>,
    },
    #[serde(rename = "tool")]
    Tool {
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        context: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        tool_call_id: Option<String>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct Live {
    pub messages: Vec<LiveMessage>,
    pub tools: Vec<LiveTool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LiveMessage {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub after: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LiveTool {
    pub id: String,
    pub name: String,
    pub context: String,
    pub state: ToolState,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Me {
    pub signed_in: bool,
    pub has_passkeys: bool,
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub environments: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub machine_load: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum Mood {
    #[serde(rename = "needs-you")]
    NeedsYou,
    #[serde(rename = "working")]
    Working,
    #[serde(rename = "idle")]
    Idle,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct OpenSession {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub source: Option<String>,
    pub title: String,
    pub messages: Vec<HistoryMessage>,
    pub running: bool,
    #[serde(deserialize_with = "required")]
    pub status: Option<ChatStatus>,
    #[serde(deserialize_with = "integer")]
    pub start: i64,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub cursor: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub next: Option<i64>,
    #[serde(rename = "refreshFrom", default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub refresh_from: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_nonempty")]
    pub moved_to: Option<String>,
    pub requests: Vec<PortalRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub live: Option<Live>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub queued: Option<Vec<QueuedMessage>>,
    pub gateway: bool,
    #[serde(deserialize_with = "required")]
    pub last_active: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub prs: Option<Vec<PullLink>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub chat_titles: Option<std::collections::HashMap<String, String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Origin {
    pub r#type: String,
    #[serde(deserialize_with = "required")]
    pub id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PinSession {
    pub pinned: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "method")]
pub enum PortalRequest {
    #[serde(rename = "approval")]
    Approval {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        answerable: bool,
        params: ApprovalParams,
    },
    #[serde(rename = "secret")]
    Secret {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        answerable: bool,
        params: SecretParams,
    },
    #[serde(rename = "clarify")]
    Clarify {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        answerable: bool,
        params: ClarifyParams,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PullLink {
    pub key: String,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct QueuedMessage {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub text: String,
    pub timestamp: f64,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub images: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RenameSession {
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RetiringSlot {
    #[serde(deserialize_with = "nonempty")]
    pub instance: String,
    pub version: String,
    pub threads: Vec<RetiringThread>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RetiringThread {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub platform: String,
    pub profile: String,
    pub tools: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SecretParams {
    #[serde(deserialize_with = "nonempty")]
    pub name: String,
    pub note: String,
    pub replace: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Sender {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "type")]
pub enum SessionEvent {
    #[serde(rename = "message.start")]
    MessageStart {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: Started,
    },
    #[serde(rename = "message.complete")]
    MessageComplete {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: Completed,
    },
    #[serde(rename = "message.queued")]
    MessageQueued {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: QueuedMessage,
    },
    #[serde(rename = "message.steered")]
    MessageSteered {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: Steered,
    },
    #[serde(rename = "gateway.message")]
    GatewayMessage {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: LiveMessage,
    },
    #[serde(rename = "tool")]
    Tool {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: LiveTool,
    },
    #[serde(rename = "turn.synced")]
    TurnSynced {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: Synced,
    },
    #[serde(rename = "session.title")]
    SessionTitle {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: TitleChanged,
    },
    #[serde(rename = "error")]
    Error {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: EventError,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct SessionRow {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub started_at: f64,
    pub preview: String,
    #[serde(deserialize_with = "integer")]
    pub message_count: i64,
    pub source: String,
    pub notifications: bool,
    pub pinned: bool,
    pub unread: bool,
    #[serde(deserialize_with = "required")]
    pub status: Option<ChatStatus>,
    pub finished: bool,
    #[serde(deserialize_with = "required")]
    pub group: Option<ChatGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub group_status: Option<GroupStatus>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SnoozeSession {
    #[serde(deserialize_with = "required")]
    pub until: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SnoozedSession {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub started_at: f64,
    pub snoozed_until: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Started {

}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Steered {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub row_id: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Synced {
    pub running: True,
    pub live: Live,
    pub queued: Vec<QueuedMessage>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct TitleChanged {
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ToolState {
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "failed")]
    Failed,
}

impl ToolState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Watch {
    #[serde(deserialize_with = "nullable_nonempty")]
    pub watch: Option<String>,
    pub looking: bool,
}
