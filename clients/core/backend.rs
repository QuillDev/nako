#[cfg(not(target_arch = "wasm32"))]
use crate::auth;
use crate::dictation::ActiveRecorder;
use crate::model::{
    AgentBuild, AppUpdateState, ArchivedSession, BackgroundProcess, ChatGroup, CommandItem,
    DesktopInfo, DictationState, DictationUpdate, DocContentResponse, DocsListResponse,
    DocsSearchResponse, EnvironmentsData, ErrorPage, GatewayLogPage, GroupArchiveIdleResult,
    CacheRate, CacheRates, GroupOverviewData, Live, LiveMessage, LiveTool, McpCatalogEntry, McpList, McpTestResult, Me,
    ModelChoice, ModelPicks, ModelPreset, ModelSelection, ModuleInfo, OpenSession, Passkey,
    PortalRequest, ProfilesState, ProviderInfo, QueuedMessage, ReleaseCheckStatus, SearchHit,
    SecretInfo, ServerReleaseState, SessionRow, SnoozedSession, TimingsPage, TranscribeResponse,
    MachineLoad, TurnTimeline, UsageData, VoiceSettings,
};
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
use crate::updater;
#[cfg(not(target_arch = "wasm32"))]
use futures_util::{SinkExt, StreamExt};
#[cfg(not(target_arch = "wasm32"))]
use reqwest::header::{COOKIE, HeaderMap, HeaderValue, ORIGIN, USER_AGENT};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;
use tokio::sync::mpsc;
#[cfg(not(target_arch = "wasm32"))]
use tokio_tungstenite::tungstenite::Message as WsMessage;
#[cfg(not(target_arch = "wasm32"))]
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

#[cfg(not(target_arch = "wasm32"))]
const UA: &str = "NakoDesktop/0.1.0-canary.2 (Rune)";

#[derive(Debug)]
pub enum UploadFile {
    Path(PathBuf),
    Handle(rune::FileHandle),
    Bytes { name: String, bytes: Vec<u8> },
}

impl UploadFile {
    pub fn name(&self) -> String {
        match self {
            Self::Path(path) => path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment")
                .to_owned(),
            Self::Handle(handle) if handle.name().is_empty() => "attachment".to_owned(),
            Self::Handle(handle) => handle.name().to_owned(),
            Self::Bytes { name, .. } => name.clone(),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn spawn_task<F>(fut: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    tokio::spawn(fut);
}

#[cfg(target_arch = "wasm32")]
fn spawn_task<F>(fut: F)
where
    F: std::future::Future<Output = ()> + 'static,
{
    wasm_bindgen_futures::spawn_local(fut);
}

#[derive(Debug)]
pub enum BackendCmd {
    Connect {
        origin: String,
        cookie: Option<String>,
    },
    StartSignIn {
        origin: String,
    },
    CancelSignIn,
    /// Web: sign in with a passkey, or make one (`setup` is a first-passkey link's token).
    #[cfg(target_arch = "wasm32")]
    PasskeySignIn {
        origin: String,
    },
    #[cfg(target_arch = "wasm32")]
    PasskeyCreate {
        origin: String,
        setup: Option<String>,
    },
    /// Web: ask the browser for notifications and register it with the server.
    #[cfg(target_arch = "wasm32")]
    EnablePush,
    /// Web: approve the desktop app's sign-in and hand its code to the app's loopback port.
    #[cfg(target_arch = "wasm32")]
    ApproveDesktop {
        origin: String,
        link: crate::links::DesktopLink,
    },
    RefreshSessions,
    LoadArchivedSessions,
    LoadSession {
        id: String,
        refresh: bool,
        since: Option<i64>,
    },
    LoadOlder {
        id: String,
        before: i64,
    },
    LoadProcesses {
        session: String,
    },
    LoadProcessLog {
        session: String,
        process_id: String,
    },
    Watch {
        session: Option<String>,
        looking: bool,
    },
    SendMessage {
        session: Option<String>,
        text: String,
        files: Vec<UploadFile>,
        model: Option<ModelSelection>,
        client_id: String,
    },
    RunCommand {
        session: String,
        text: String,
    },
    StopTurn {
        session: String,
    },
    AnswerRequest {
        request_id: String,
        result: Value,
    },
    PinSession {
        session: String,
        pinned: bool,
    },
    ArchiveSession {
        session: String,
        archived: bool,
    },
    SnoozeSession {
        session: String,
        until: Option<f64>,
    },
    RenameSession {
        session: String,
        title: String,
    },
    SetSessionModel {
        session: String,
        pick: ModelSelection,
    },
    LoadDefaultModel {
        force_refresh: bool,
    },
    SetDefaultModel {
        pick: ModelSelection,
    },
    RefreshModelPicks,
    SaveModelPreset {
        preset: ModelPreset,
    },
    RemoveModelPreset {
        id: String,
    },
    Search {
        query: String,
    },
    FetchPreview {
        url: String,
        thumbnail: bool,
        request: std::sync::Arc<()>,
    },
    FetchFile {
        url: String,
    },
    SignOut,

    // Groups
    LoadGroups,
    LoadGroupOverview {
        group: String,
    },
    ArchiveIdleInGroup {
        group: String,
        dry_run: bool,
    },
    LoadMiniThread {
        session: String,
        since: Option<i64>,
    },
    SendMiniMessage {
        session: String,
        group: String,
        text: String,
        files: Vec<UploadFile>,
    },
    CreateGroup {
        name: String,
        assign_session: Option<String>,
    },
    SetSessionGroup {
        session: String,
        group: Option<String>,
    },
    UpdateGroup {
        group: String,
        body: Value,
    },
    DeleteGroup {
        group: String,
    },
    ArchiveGroup {
        group: String,
        sessions: Vec<String>,
    },

    // Settings: General / Account / Nako
    SetName {
        name: String,
    },
    /// Rings the owner's phone as a wake-up alarm would.
    #[cfg(target_os = "android")]
    TestWake,
    LoadPasskeys,
    RemovePasskey {
        id: String,
    },
    LoadProfiles,
    SetProfile {
        profile: String,
    },
    LoadSlackJudge,
    SetSlackJudge {
        pick: ModelSelection,
    },
    LoadVoice,
    SetVoiceActive {
        id: Option<String>,
    },
    SetVoiceSpeed {
        speed: f64,
    },
    LoadDictation {
        include_models: bool,
    },
    UpdateDictation {
        update: DictationUpdate,
    },
    StartDictation,
    CancelDictation,
    FinishDictation,
    #[cfg(test)]
    TranscribeWav {
        wav: Vec<u8>,
    },

    // Settings: Errors, Performance, Usage, Logs
    LoadErrors {
        before: Option<i64>,
        shell: bool,
    },
    LoadTimings {
        session: Option<String>,
        before: Option<f64>,
    },
    LoadTurnTimeline {
        turn_id: i64,
    },
    LoadUsage,
    RedeemUsageReset {
        provider: String,
        account: String,
        grant: String,
    },
    LoadGatewayLog {
        platform: Option<String>,
        kind: Option<String>,
        text: Option<String>,
        to_nako: bool,
        before: Option<f64>,
    },

    // Settings: Providers, Secrets, MCP, Desktops, Environments
    LoadProviders,
    SetProviderKey {
        slug: String,
        value: String,
    },
    RemoveProviderKey {
        slug: String,
    },
    RemoveProviderAccount {
        slug: String,
        account: String,
    },
    SaveCustomProvider {
        form: u64,
        body: Value,
    },
    LoadProviderIcon {
        form: u64,
        handle: rune::FileHandle,
    },
    LoadSecrets,
    RevealSecret {
        name: String,
        copy: bool,
    },
    SaveSecret {
        name: String,
        value: String,
        note: String,
    },
    RemoveSecret {
        name: String,
    },
    LoadModules,
    /// Turns a module on or off, saves its settings (all of them), or both.
    SetModule {
        name: String,
        enabled: Option<bool>,
        settings: Option<Map<String, Value>>,
    },
    LoadMcp,
    LoadMcpCatalog,
    SetMcpEnabled {
        name: String,
        enabled: bool,
    },
    TestMcp {
        name: String,
    },
    SetMcpTools {
        name: String,
        tools: Vec<String>,
        on: Vec<String>,
    },
    RemoveMcp {
        name: String,
    },
    InstallMcpCatalog {
        name: String,
        env: HashMap<String, String>,
    },
    AddCustomMcp {
        name: String,
        url: Option<String>,
        command: Option<String>,
        args: Vec<String>,
        token: Option<String>,
    },
    LoadDesktops,
    CreateDesktop {
        name: String,
    },
    DesktopAction {
        name: String,
        action: String,
    },
    LoadEnvironments,
    StopEnvironment {
        name: String,
    },

    // Docs
    LoadDocsList,
    SearchDocs {
        query: String,
    },
    LoadDocItem {
        id: String,
        tab: Option<String>,
    },

    // Native app self-updater
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    StartAutoUpdater,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    CheckAppUpdate {
        manual: bool,
    },
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    InstallAppUpdate {
        staged_path: String,
        version: String,
        update_server_first: bool,
    },

    // Server / portal release updater (`/api/release`)
    CheckServerRelease,
    StartServerReleaseUpdate,
}

#[derive(Debug)]
pub enum MessageDelivery {
    Queued {
        id: String,
        text: String,
        timestamp: f64,
    },
    Started {
        row_id: Option<Value>,
        timestamp: Option<f64>,
    },
    Stopped,
}

#[derive(Debug)]
pub enum BackendEvent {
    MeLoaded {
        origin: String,
        me: Me,
    },
    NameSaved(String),
    SignedOut,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    SignInUrl {
        url: String,
    },
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    SignInComplete {
        origin: String,
        cookie: String,
    },
    SignInFailed(String),
    /// Web: a passkey ceremony finished; the browser now holds the login cookie.
    #[cfg(target_arch = "wasm32")]
    PasskeyDone,
    WsLinked(bool),
    HubConnected(Option<AgentBuild>),
    HubDisconnected,
    AgentBuild(AgentBuild),
    SessionsLoaded(Vec<SessionRow>),
    SnoozedSessionsLoaded(Vec<SnoozedSession>),
    ArchivedSessionsLoaded(Vec<ArchivedSession>),
    CommandsLoaded(Vec<CommandItem>),
    DefaultModelLoaded(ModelChoice),
    ModelPicksLoaded(ModelPicks),
    SessionLoaded {
        session: OpenSession,
        refresh: bool,
        since: Option<i64>,
    },
    OlderLoaded {
        session_id: String,
        before: i64,
        older: OpenSession,
    },
    ProcessesLoaded {
        session_id: String,
        processes: Vec<BackgroundProcess>,
    },
    ProcessLogLoaded {
        process_id: String,
        output: String,
    },
    SessionModelLoaded {
        session_id: String,
        choice: ModelChoice,
    },
    ModelConfirmationNeeded {
        session_id: String,
        pick: ModelSelection,
        confirmation: String,
        message: String,
    },
    StatusChanged {
        session: String,
        status: Option<String>,
        unread: bool,
    },
    RequestAdded {
        session: String,
        request: PortalRequest,
    },
    RequestClosed {
        session: String,
        id: String,
    },
    Alert {
        session: Option<String>,
        title: String,
        body: String,
    },
    SessionMoved {
        from: String,
        to: String,
    },
    TurnStarted {
        session: String,
    },
    LiveMessageUpdate {
        session: String,
        message: LiveMessage,
    },
    LiveToolUpdate {
        session: String,
        tool: LiveTool,
    },
    MessageQueued {
        session: String,
        item: QueuedMessage,
    },
    MessageDelivered {
        session: String,
        client_id: String,
        delivery: MessageDelivery,
    },
    MessageSendFailed {
        session: String,
        client_id: String,
        error: String,
    },
    MessageSteered {
        session: String,
        id: String,
        row_id: Option<Value>,
    },
    TurnSynced {
        session: String,
        live: Option<Live>,
        queued: Vec<QueuedMessage>,
    },
    TurnCompleted {
        session: String,
    },
    SessionTitleChanged {
        session: String,
        title: String,
    },
    SessionCreated {
        session: String,
    },
    CommandOutput {
        session: String,
        text: String,
    },
    SearchResults {
        query: String,
        hits: Vec<SearchHit>,
    },
    PreviewFetched {
        request: std::sync::Arc<()>,
        bytes: Option<Vec<u8>>,
    },
    FileFetched {
        url: String,
        bytes: Vec<u8>,
    },
    FileFailed {
        url: String,
    },
    GroupsLoaded(Vec<ChatGroup>),
    GroupOverviewLoaded {
        group: String,
        data: Box<GroupOverviewData>,
    },
    GroupOverviewFailed {
        group: String,
        error: String,
    },
    GroupArchiveIdleResult {
        group: String,
        result: GroupArchiveIdleResult,
    },
    MiniThreadLoaded {
        session: String,
        opened: Box<OpenSession>,
        since: Option<i64>,
    },
    MiniThreadFailed {
        session: String,
        error: String,
    },
    RemoteInvalidated(&'static str),

    // Settings events
    PasskeysLoaded(Vec<Passkey>),
    ProfilesLoaded(ProfilesState),
    SlackJudgeLoaded(Option<ModelChoice>),
    VoiceLoaded(Option<VoiceSettings>),
    DictationLoaded(Option<DictationState>),
    DictationRecordingStarted,
    DictationRecordingTick {
        elapsed_secs: u32,
        level: f32,
    },
    DictationTranscribing,
    DictationTranscript(String),
    DictationCancelled,
    DictationFailed(String),
    ErrorsLoaded {
        page: ErrorPage,
        append: bool,
    },
    TimingsLoaded {
        session: Option<String>,
        page: TimingsPage,
        append: bool,
    },
    TurnTimelineLoaded(TurnTimeline),
    UsageLoaded(Option<UsageData>),
    GatewayLogLoaded {
        page: GatewayLogPage,
        append: bool,
    },
    ProvidersLoaded(Option<Vec<ProviderInfo>>),
    CustomProviderSaved(u64, Result<(), String>),
    /// A picked icon shrunk to a small PNG, or why it couldn't be.
    ProviderIconLoaded(u64, Result<Vec<u8>, String>),
    SecretsLoaded(Option<Vec<SecretInfo>>),
    SecretRevealed {
        name: String,
        value: String,
        copy: bool,
    },
    ModulesLoaded(Option<Vec<ModuleInfo>>),
    ModuleSaved {
        name: String,
        list: Vec<ModuleInfo>,
    },
    ModuleSaveFailed {
        name: String,
        turning_on: bool,
        error: String,
    },
    McpLoaded(Option<McpList>),
    McpCatalogLoaded(Vec<McpCatalogEntry>),
    McpTested {
        name: String,
        result: McpTestResult,
    },
    DesktopsLoaded(Vec<DesktopInfo>),
    EnvironmentsLoaded(Option<EnvironmentsData>),
    /// The server's memory and CPU use; `None` when the install doesn't report it.
    MachineLoadLoaded(Option<MachineLoad>),
    /// Providers whose cache hit rate over six hours is under the warning line.
    CacheWarningsLoaded(Vec<CacheRate>),
    SettingsNotice(String),

    // Docs events
    DocsListLoaded(DocsListResponse),
    DocsSearchLoaded(DocsSearchResponse),
    DocContentLoaded(DocContentResponse),

    // Native app self-updater
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    AppUpdate(AppUpdateState),
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    QuitForUpdate,

    // Server / portal release updater (`/api/release`)
    ServerReleaseLoaded(Option<ServerReleaseState>),
    ServerReleaseCheckStatus(ReleaseCheckStatus),
    ServerReleaseUpdateError(Option<String>),

    Error(String),
}

pub struct BackendBridge {
    tx: mpsc::UnboundedSender<BackendCmd>,
}

impl BackendBridge {
    pub fn spawn(emit: impl Fn(BackendEvent) + Send + Sync + 'static) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let emit = std::sync::Arc::new(emit);
        #[cfg(not(target_arch = "wasm32"))]
        std::thread::Builder::new()
            .name("nako-backend".into())
            .spawn(move || {
                let rt = match tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(e) => {
                        emit(BackendEvent::Error(format!("Failed to start runtime: {e}")));
                        return;
                    }
                };
                rt.block_on(run_worker(rx, emit));
            })
            .expect("spawn backend thread");
        #[cfg(target_arch = "wasm32")]
        wasm_bindgen_futures::spawn_local(run_worker(rx, emit));
        Self { tx }
    }

    pub fn send(&self, cmd: BackendCmd) {
        let _ = self.tx.send(cmd);
    }
}

pub(crate) struct SessionCreds {
    origin: String,
    #[cfg(not(target_arch = "wasm32"))]
    cookie: Option<String>,
    http: reqwest::Client,
    // Keep a slower page read from overwriting a refresh or a saved default.
    default_model_lock: tokio::sync::Mutex<()>,
}

async fn fetch_chat_file(
    creds: Option<&SessionCreds>,
    url: &str,
    thumbnail: bool,
) -> Option<Vec<u8>> {
    // Never send credentials to a URL supplied by message text.
    if !url.starts_with("/api/file?") {
        return None;
    }
    let resp = creds?.get(url).send().await.ok()?.error_for_status().ok()?;
    const THUMBNAIL_LIMIT: u64 = 2 * 1024 * 1024;
    if thumbnail
        && resp
            .content_length()
            .is_none_or(|size| size > THUMBNAIL_LIMIT)
    {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    (!thumbnail || bytes.len() as u64 <= THUMBNAIL_LIMIT).then(|| bytes.to_vec())
}

impl SessionCreds {
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn new(origin: String, cookie: Option<String>) -> Self {
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static(UA));
        if let Ok(val) = HeaderValue::from_str(&origin) {
            headers.insert(ORIGIN, val);
        }
        if let Some(ref c) = cookie
            && let Ok(val) = HeaderValue::from_str(c)
        {
            headers.insert(COOKIE, val);
        }
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            cookie,
            http,
            default_model_lock: tokio::sync::Mutex::new(()),
        }
    }

    #[cfg(target_arch = "wasm32")]
    fn new(origin: String, _cookie: Option<String>) -> Self {
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            http: reqwest::Client::new(),
            default_model_lock: tokio::sync::Mutex::new(()),
        }
    }

    fn url(&self, path: &str) -> String {
        if path.starts_with("http://") || path.starts_with("https://") {
            path.to_owned()
        } else {
            format!("{}{}", self.origin, path)
        }
    }

    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        let req = self.http.get(self.url(path));
        #[cfg(target_arch = "wasm32")]
        let req = req.fetch_credentials_include();
        req
    }

    fn post(&self, path: &str) -> reqwest::RequestBuilder {
        let req = self.http.post(self.url(path));
        #[cfg(target_arch = "wasm32")]
        let req = req.fetch_credentials_include();
        req
    }

    async fn get_json_status<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
    ) -> Result<T, (u16, String)> {
        let resp = self
            .get(path)
            .send()
            .await
            .map_err(|e| (0, format!("Network error: {e}")))?;
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        if status == 401 {
            return Err((401, "401".to_owned()));
        }
        if !(200..300).contains(&status) {
            return Err((status, extract_error(&text, status)));
        }
        serde_json::from_str(&text).map_err(|e| (status, format!("Decode error on {path}: {e}")))
    }

    async fn get_json<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T, String> {
        self.get_json_status(path).await.map_err(|(_, msg)| msg)
    }

    async fn post_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        body: Value,
    ) -> Result<T, String> {
        self.post_json_timeout(path, body, None).await
    }

    async fn post_json_timeout<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        body: Value,
        timeout_secs: Option<u64>,
    ) -> Result<T, String> {
        let req = self.post(path).json(&body);
        #[cfg(not(target_arch = "wasm32"))]
        let req = if let Some(secs) = timeout_secs {
            req.timeout(Duration::from_secs(secs))
        } else {
            req
        };
        #[cfg(target_arch = "wasm32")]
        let _ = timeout_secs;
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Network error: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 401 {
            return Err("401".to_owned());
        }
        if !status.is_success() {
            return Err(extract_error(&text, status.as_u16()));
        }
        if text.trim().is_empty() {
            serde_json::from_str("null").map_err(|e| format!("Decode error: {e}"))
        } else {
            serde_json::from_str(&text).map_err(|e| format!("Decode error on {path}: {e}"))
        }
    }

    async fn post_wav(&self, path: &str, wav: Vec<u8>) -> Result<TranscribeResponse, String> {
        let req = self
            .post(path)
            .header("Content-Type", "audio/wav")
            .body(wav);
        #[cfg(not(target_arch = "wasm32"))]
        let req = req.timeout(Duration::from_secs(120));
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Network error: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 401 {
            return Err("401".to_owned());
        }
        if !status.is_success() {
            return Err(extract_error(&text, status.as_u16()));
        }
        serde_json::from_str(&text).map_err(|e| format!("Decode error on {path}: {e}"))
    }
}

fn extract_error(body: &str, status: u16) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_owned))
        .unwrap_or_else(|| {
            let trimmed = body.trim();
            if !trimmed.is_empty() && trimmed.len() < 160 && !trimmed.starts_with('<') {
                trimmed.to_owned()
            } else {
                format!("Request failed (HTTP {status})")
            }
        })
}

#[cfg(not(target_arch = "wasm32"))]
struct WsStop(tokio::task::AbortHandle);
#[cfg(not(target_arch = "wasm32"))]
impl WsStop {
    fn stop(self) {
        self.0.abort();
    }
}

#[cfg(target_arch = "wasm32")]
struct WsStop(tokio::sync::oneshot::Sender<()>);
#[cfg(target_arch = "wasm32")]
impl WsStop {
    fn stop(self) {
        let _ = self.0.send(());
    }
}

enum DictationWorkerMsg {
    Started {
        generation: u64,
        res: Result<ActiveRecorder, String>,
    },
    StateFetched {
        preparing: bool,
        include_models: bool,
    },
}

const RELEASE_POLL_IDLE_MS: u64 = 60_000;
/// Memory and CPU refresh every tick; cache hit rates every `LOAD_POLL_CACHE_EVERY` ticks.
const LOAD_POLL_MS: u64 = 15_000;
const LOAD_POLL_CACHE_EVERY: u32 = 4;
const RELEASE_POLL_UPDATING_MS: u64 = 3_000;
const RELEASE_CHECK_SHOW_MS: u64 = 3_000;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
const SERVER_UPDATE_WAIT_POLL_MS: u64 = 1_500;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
const SERVER_UPDATE_WAIT_MAX_SECS: u64 = 90;

enum ReleasePollWake {
    Updating { from: Option<String> },
}

async fn run_worker(
    mut rx: mpsc::UnboundedReceiver<BackendCmd>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    let mut creds: Option<std::sync::Arc<SessionCreds>> = None;
    let mut ws_abort: Option<WsStop> = None;
    let mut ws_out: Option<mpsc::UnboundedSender<String>> = None;
    #[cfg(not(target_arch = "wasm32"))]
    let mut signin_abort: Option<tokio::task::AbortHandle> = None;
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let update_busy = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let install_in_flight = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let staged_update: std::sync::Arc<tokio::sync::Mutex<Option<(String, PathBuf)>>> =
        std::sync::Arc::new(tokio::sync::Mutex::new(None));
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let mut auto_updater_started = false;
    let mut release_poll_stop: Option<tokio::sync::oneshot::Sender<()>> = None;
    let mut release_poll_wake: Option<mpsc::UnboundedSender<ReleasePollWake>> = None;
    let release_check_gen = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let release_update_gen = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let mut watched_session: Option<String> = None;
    let mut is_looking = true;
    let looking_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mut load_poll_stop: Option<tokio::sync::oneshot::Sender<()>> = None;

    let (dict_tx, mut dict_rx) = mpsc::unbounded_channel::<DictationWorkerMsg>();
    let mut dictation_recorder: Option<ActiveRecorder> = None;
    let mut dictation_gen: u64 = 0;
    let dictation_tick_gen = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let mut dictation_transcribe_cancel: Option<tokio::sync::oneshot::Sender<()>> = None;
    let mut dictation_poll_cancel: Option<tokio::sync::oneshot::Sender<()>> = None;
    let mut dictation_poll_models = false;

    loop {
        let next_cmd = {
            let cmd_fut = std::pin::pin!(rx.recv());
            let dict_fut = std::pin::pin!(dict_rx.recv());
            match futures_util::future::select(cmd_fut, dict_fut).await {
                futures_util::future::Either::Left((Some(cmd), _)) => Some(cmd),
                futures_util::future::Either::Left((None, _)) => break,
                futures_util::future::Either::Right((Some(msg), _)) => {
                    match msg {
                        DictationWorkerMsg::Started { generation, res } => {
                            if generation != dictation_gen {
                                if let Ok(rec) = res {
                                    rec.cancel();
                                }
                            } else {
                                match res {
                                    Ok(rec) => {
                                        dictation_recorder = Some(rec);
                                        emit(BackendEvent::DictationRecordingStarted);
                                    }
                                    Err(err) => {
                                        emit(BackendEvent::DictationFailed(err));
                                    }
                                }
                            }
                        }
                        DictationWorkerMsg::StateFetched {
                            preparing,
                            include_models,
                        } => {
                            if include_models {
                                dictation_poll_models = true;
                            }
                            if preparing {
                                if dictation_poll_cancel.is_none()
                                    && let Some(c) = creds.clone()
                                {
                                    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel();
                                    dictation_poll_cancel = Some(cancel_tx);
                                    let emit_poll = emit.clone();
                                    let dict_tx_poll = dict_tx.clone();
                                    let with_models = dictation_poll_models;
                                    spawn_task(async move {
                                        loop {
                                            if sleep_or_cancel(800, &mut cancel_rx).await {
                                                return;
                                            }
                                            let path = if with_models {
                                                "/api/dictation?models=1"
                                            } else {
                                                "/api/dictation"
                                            };
                                            match c.get_json_status::<DictationState>(path).await {
                                                Ok(st) => {
                                                    let still = st.is_preparing();
                                                    emit_poll(BackendEvent::DictationLoaded(Some(
                                                        st,
                                                    )));
                                                    if !still {
                                                        let _ = dict_tx_poll.send(
                                                            DictationWorkerMsg::StateFetched {
                                                                preparing: false,
                                                                include_models: false,
                                                            },
                                                        );
                                                        return;
                                                    }
                                                }
                                                Err(_) => {
                                                    let _ = dict_tx_poll.send(
                                                        DictationWorkerMsg::StateFetched {
                                                            preparing: false,
                                                            include_models: false,
                                                        },
                                                    );
                                                    return;
                                                }
                                            }
                                        }
                                    });
                                }
                            } else if let Some(tx) = dictation_poll_cancel.take() {
                                let _ = tx.send(());
                            }
                        }
                    }
                    None
                }
                futures_util::future::Either::Right((None, _)) => None,
            }
        };
        let Some(cmd) = next_cmd else {
            continue;
        };
        match cmd {
            BackendCmd::Connect { origin, cookie } => {
                if let Some(handle) = ws_abort.take() {
                    handle.stop();
                }
                ws_out = None;
                dictation_gen = dictation_gen.wrapping_add(1);
                dictation_tick_gen.store(dictation_gen, std::sync::atomic::Ordering::Release);
                if let Some(rec) = dictation_recorder.take() {
                    rec.cancel();
                }
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                if let Some(tx) = dictation_poll_cancel.take() {
                    let _ = tx.send(());
                }
                dictation_poll_models = false;
                if let Some(tx) = release_poll_stop.take() {
                    let _ = tx.send(());
                }
                release_poll_wake = None;
                if let Some(tx) = load_poll_stop.take() {
                    let _ = tx.send(());
                }
                release_check_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                release_update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);

                let c = std::sync::Arc::new(SessionCreds::new(origin.clone(), cookie));
                creds = Some(c.clone());

                match c.get_json::<Me>("/api/me").await {
                    Ok(me) => {
                        let signed_in = me.signed_in;
                        let machine_load = me.machine_load.unwrap_or(false);
                        emit(BackendEvent::MeLoaded {
                            origin: origin.clone(),
                            me,
                        });
                        if signed_in {
                            let (out_tx, out_rx) = mpsc::unbounded_channel();
                            ws_out = Some(out_tx.clone());
                            let _ = out_tx.send(
                                json!({ "watch": watched_session, "looking": is_looking })
                                    .to_string(),
                            );
                            let ws_creds = c.clone();
                            let ws_emit = emit.clone();
                            #[cfg(not(target_arch = "wasm32"))]
                            {
                                let handle = tokio::spawn(async move {
                                    run_ws_loop(ws_creds, out_rx, ws_emit).await;
                                });
                                ws_abort = Some(WsStop(handle.abort_handle()));
                            }
                            #[cfg(target_arch = "wasm32")]
                            {
                                let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();
                                wasm_bindgen_futures::spawn_local(async move {
                                    run_ws_loop(ws_creds, out_rx, stop_rx, ws_emit).await;
                                });
                                ws_abort = Some(WsStop(stop_tx));
                            }

                            spawn_initial_loads(c.clone(), emit.clone(), dict_tx.clone());

                            let (load_stop_tx, load_stop_rx) = tokio::sync::oneshot::channel();
                            load_poll_stop = Some(load_stop_tx);
                            spawn_task(run_load_poll(
                                c.clone(),
                                emit.clone(),
                                machine_load,
                                looking_flag.clone(),
                                load_stop_rx,
                            ));

                            let (rel_stop_tx, rel_stop_rx) = tokio::sync::oneshot::channel();
                            let (rel_wake_tx, rel_wake_rx) = mpsc::unbounded_channel();
                            release_poll_stop = Some(rel_stop_tx);
                            release_poll_wake = Some(rel_wake_tx);
                            let rel_emit = emit.clone();
                            let rel_dict_tx = dict_tx.clone();
                            let rel_update_gen = release_update_gen.clone();
                            spawn_task(async move {
                                run_server_release_poll(
                                    c,
                                    rel_emit,
                                    rel_dict_tx,
                                    rel_update_gen,
                                    rel_stop_rx,
                                    rel_wake_rx,
                                )
                                .await;
                            });
                        }
                    }
                    Err(err) if err == "401" => {
                        emit(BackendEvent::SignedOut);
                    }
                    Err(err) => {
                        emit(BackendEvent::Error(format!(
                            "Could not reach {origin}: {err}"
                        )));
                    }
                }
            }

            BackendCmd::StartSignIn { origin } => {
                #[cfg(not(target_arch = "wasm32"))]
                {
                    if let Some(handle) = signin_abort.take() {
                        handle.abort();
                    }
                    match auth::begin_signin(&origin).await {
                        Ok(pending) => {
                            let url = pending.browser_url.clone();
                            emit(BackendEvent::SignInUrl { url });
                            let emit_done = emit.clone();
                            let origin_done = origin.clone();
                            let handle = tokio::spawn(async move {
                                match pending.finish(Duration::from_secs(300)).await {
                                    Ok(cookie) => {
                                        emit_done(BackendEvent::SignInComplete {
                                            origin: origin_done,
                                            cookie,
                                        });
                                    }
                                    Err(err) => {
                                        emit_done(BackendEvent::SignInFailed(err));
                                    }
                                }
                            });
                            signin_abort = Some(handle.abort_handle());
                        }
                        Err(err) => emit(BackendEvent::SignInFailed(err)),
                    }
                }
                #[cfg(target_arch = "wasm32")]
                {
                    let _ = origin;
                    emit(BackendEvent::SignInFailed(
                        "Sign in on Portal in this browser, then click Retry.".to_owned(),
                    ));
                }
            }

            BackendCmd::CancelSignIn => {
                #[cfg(not(target_arch = "wasm32"))]
                if let Some(handle) = signin_abort.take() {
                    handle.abort();
                }
            }

            #[cfg(target_arch = "wasm32")]
            BackendCmd::PasskeySignIn { origin } => {
                let emit = emit.clone();
                spawn_task(async move {
                    let c = SessionCreds::new(origin, None);
                    match passkey_sign_in(&c).await {
                        Ok(()) => emit(BackendEvent::PasskeyDone),
                        Err(e) => emit(BackendEvent::SignInFailed(e)),
                    }
                });
            }

            #[cfg(target_arch = "wasm32")]
            BackendCmd::PasskeyCreate { origin, setup } => {
                let emit = emit.clone();
                spawn_task(async move {
                    let c = SessionCreds::new(origin, None);
                    match passkey_create(&c, setup).await {
                        Ok(()) => emit(BackendEvent::PasskeyDone),
                        Err(e) => emit(BackendEvent::SignInFailed(e)),
                    }
                });
            }

            #[cfg(target_arch = "wasm32")]
            BackendCmd::ApproveDesktop { origin, link } => {
                let emit = emit.clone();
                spawn_task(async move {
                    let c = SessionCreds::new(origin, None);
                    let body = json!({ "challenge": link.challenge });
                    match c.post_json::<Value>("/api/desktop/link", body).await {
                        Ok(v) => {
                            let code = v["code"].as_str().unwrap_or_default();
                            let query = url::form_urlencoded::Serializer::new(String::new())
                                .append_pair("code", code)
                                .append_pair("state", &link.state)
                                .finish();
                            let target = format!("http://127.0.0.1:{}/callback?{query}", link.port);
                            if let Some(w) = web_sys::window() {
                                let _ = w.location().set_href(&target);
                            }
                        }
                        Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                        Err(e) => emit(BackendEvent::SignInFailed(e)),
                    }
                });
            }

            BackendCmd::RefreshSessions => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json::<Vec<SessionRow>>("/api/sessions").await {
                            Ok(rows) => emit(BackendEvent::SessionsLoaded(rows)),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                        if let Ok(rows) = c
                            .get_json::<Vec<SnoozedSession>>("/api/sessions?snoozed=only")
                            .await
                        {
                            emit(BackendEvent::SnoozedSessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::LoadArchivedSessions => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Ok(rows) = c
                            .get_json::<Vec<ArchivedSession>>("/api/sessions?archived=only")
                            .await
                        {
                            emit(BackendEvent::ArchivedSessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::LoadSession { id, refresh, since } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let since = since.filter(|&s| s > 0);
                        match fetch_session_page(&c, &id, since).await {
                            Ok(OpenSession { moved_to: Some(to), .. }) if to != id => {
                                emit(BackendEvent::SessionMoved { from: id, to });
                                return;
                            }
                            Ok(session) => emit(BackendEvent::SessionLoaded {
                                session,
                                refresh,
                                since,
                            }),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                        if !refresh {
                            let model_path = format!("/api/sessions/{}/model", encode_seg(&id));
                            if let Ok(choice) = c.get_json::<ModelChoice>(&model_path).await {
                                emit(BackendEvent::SessionModelLoaded {
                                    session_id: id.clone(),
                                    choice,
                                });
                            }
                            let proc_path = format!("/api/sessions/{}/processes", encode_seg(&id));
                            if let Ok(procs) = c.get_json::<Vec<BackgroundProcess>>(&proc_path).await
                            {
                                emit(BackendEvent::ProcessesLoaded {
                                    session_id: id,
                                    processes: procs,
                                });
                            }
                        }
                    });
                }
            }

            BackendCmd::LoadOlder { id, before } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!(
                            "/api/sessions/{}?paging=row&before={before}",
                            encode_seg(&id)
                        );
                        match c.get_json::<OpenSession>(&path).await {
                            Ok(older) => emit(BackendEvent::OlderLoaded {
                                session_id: id,
                                before,
                                older,
                            }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadProcesses { session } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/processes", encode_seg(&session));
                        if let Ok(processes) = c.get_json::<Vec<BackgroundProcess>>(&path).await {
                            emit(BackendEvent::ProcessesLoaded {
                                session_id: session,
                                processes,
                            });
                        }
                    });
                }
            }

            BackendCmd::LoadProcessLog {
                session,
                process_id,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!(
                            "/api/sessions/{}/processes/{}/log",
                            encode_seg(&session),
                            encode_seg(&process_id)
                        );
                        match c.get_json::<Value>(&path).await {
                            Ok(val) => {
                                let out = val
                                    .get("output")
                                    .or_else(|| val.get("log"))
                                    .and_then(|v| v.as_str())
                                    .map(str::to_owned)
                                    .or_else(|| val.as_str().map(str::to_owned))
                                    .unwrap_or_else(|| val.to_string());
                                emit(BackendEvent::ProcessLogLoaded {
                                    process_id,
                                    output: out,
                                });
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::Watch { session, looking } => {
                watched_session = session.clone();
                is_looking = looking;
                looking_flag.store(looking, std::sync::atomic::Ordering::Release);
                if let Some(ref tx) = ws_out {
                    let _ = tx.send(json!({ "watch": session, "looking": looking }).to_string());
                }
            }

            BackendCmd::SendMessage {
                session,
                text,
                files,
                model,
                client_id,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let mut form = reqwest::multipart::Form::new().text("text", text.clone());
                        if session.is_some() {
                            form = form.text("id", client_id.clone());
                        }
                        if let Some(pick) = model
                            && let Ok(raw) = serde_json::to_string(&pick)
                        {
                            form = form.text("model", raw);
                        }
                        for (i, file) in files.into_iter().enumerate() {
                            let preview = sent_image_url(&client_id, i, &file.name());
                            let show = |bytes: &[u8]| {
                                if session.is_some() && crate::model::is_image_path(&preview) {
                                    emit(BackendEvent::FileFetched {
                                        url: preview.clone(),
                                        bytes: bytes.to_vec(),
                                    });
                                }
                            };
                            match file {
                                UploadFile::Bytes { name, bytes } => {
                                    show(&bytes);
                                    let part =
                                        reqwest::multipart::Part::bytes(bytes).file_name(name);
                                    form = form.part("file", part);
                                }
                                UploadFile::Handle(handle) => match handle.read().await {
                                    Ok(bytes) => {
                                        show(&bytes);
                                        let name = if handle.name().is_empty() {
                                            "attachment".to_owned()
                                        } else {
                                            handle.name().to_owned()
                                        };
                                        let part = reqwest::multipart::Part::bytes(bytes)
                                            .file_name(name);
                                        let part = if let Some(mime) = handle.mime()
                                            && reqwest::multipart::Part::bytes(Vec::new())
                                                .mime_str(mime)
                                                .is_ok()
                                        {
                                            part.mime_str(mime).expect("validated mime")
                                        } else {
                                            part
                                        };
                                        form = form.part("file", part);
                                    }
                                    Err(e) => {
                                        let error = format!(
                                            "Could not read attachment {}: {e}",
                                            handle.name()
                                        );
                                        if let Some(session_id) = session {
                                            emit(BackendEvent::MessageSendFailed {
                                                session: session_id,
                                                client_id,
                                                error,
                                            });
                                        } else {
                                            emit(BackendEvent::Error(error));
                                        }
                                        return;
                                    }
                                },
                                UploadFile::Path(path) => {
                                    #[cfg(not(target_arch = "wasm32"))]
                                    if let Ok(bytes) = tokio::fs::read(&path).await {
                                        show(&bytes);
                                        let name = path
                                            .file_name()
                                            .and_then(|n| n.to_str())
                                            .unwrap_or("attachment")
                                            .to_owned();
                                        let part =
                                            reqwest::multipart::Part::bytes(bytes).file_name(name);
                                        form = form.part("file", part);
                                    }
                                    #[cfg(target_arch = "wasm32")]
                                    let _ = path;
                                }
                            }
                        }
                        let endpoint = match &session {
                            Some(id) => format!("/api/sessions/{}/messages", encode_seg(id)),
                            None => "/api/sessions".to_owned(),
                        };
                        let resp = c.post(&endpoint).multipart(form).send().await;
                        match resp {
                            Ok(r) => {
                                let status = r.status();
                                let body = r.text().await.unwrap_or_default();
                                if status.as_u16() == 401 {
                                    emit(BackendEvent::SignedOut);
                                } else if !status.is_success() {
                                    let error = extract_error(&body, status.as_u16());
                                    if let Some(session_id) = session {
                                        emit(BackendEvent::MessageSendFailed {
                                            session: session_id,
                                            client_id,
                                            error,
                                        });
                                    } else {
                                        emit(BackendEvent::Error(error));
                                    }
                                } else if let Some(session_id) = session {
                                    let v =
                                        serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
                                    let delivery = match v.get("status").and_then(|s| s.as_str()) {
                                        Some("stopped") => MessageDelivery::Stopped,
                                        Some("queued") => {
                                            let id = v
                                                .get("id")
                                                .and_then(|s| s.as_str())
                                                .filter(|s| !s.is_empty())
                                                .unwrap_or(&client_id)
                                                .to_owned();
                                            let timestamp = v
                                                .get("timestamp")
                                                .and_then(|t| t.as_f64())
                                                .unwrap_or_else(|| {
                                                    chrono::Utc::now().timestamp() as f64
                                                });
                                            MessageDelivery::Queued {
                                                id,
                                                text,
                                                timestamp,
                                            }
                                        }
                                        _ => {
                                            let row_id =
                                                v.get("row_id").filter(|r| !r.is_null()).cloned();
                                            let timestamp =
                                                v.get("timestamp").and_then(|t| t.as_f64());
                                            MessageDelivery::Started { row_id, timestamp }
                                        }
                                    };
                                    emit(BackendEvent::MessageDelivered {
                                        session: session_id,
                                        client_id,
                                        delivery,
                                    });
                                } else if let Ok(v) = serde_json::from_str::<Value>(&body)
                                    && let Some(new_id) = v.get("session").and_then(|s| s.as_str())
                                {
                                    emit(BackendEvent::SessionCreated {
                                        session: new_id.to_owned(),
                                    });
                                }
                            }
                            Err(e) => {
                                let error = format!("Send failed: {e}");
                                if let Some(session_id) = session {
                                    emit(BackendEvent::MessageSendFailed {
                                        session: session_id,
                                        client_id,
                                        error,
                                    });
                                } else {
                                    emit(BackendEvent::Error(error));
                                }
                            }
                        }
                    });
                }
            }

            BackendCmd::RunCommand { session, text } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/command", encode_seg(&session));
                        match c.post_json::<Value>(&path, json!({ "text": text })).await {
                            Ok(v) => {
                                let out = v
                                    .get("output")
                                    .or_else(|| v.get("text"))
                                    .or_else(|| v.get("message"))
                                    .and_then(|s| s.as_str())
                                    .unwrap_or("")
                                    .to_owned();
                                if !out.is_empty() {
                                    emit(BackendEvent::CommandOutput { session, text: out });
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::StopTurn { session } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/stop", encode_seg(&session));
                        if let Err(e) = c.post_json::<Value>(&path, json!({})).await {
                            emit(BackendEvent::Error(e));
                        }
                    });
                }
            }

            BackendCmd::AnswerRequest { request_id, result } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/requests/{}", encode_seg(&request_id));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "result": result }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        }
                    });
                }
            }

            BackendCmd::PinSession { session, pinned } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/pin", encode_seg(&session));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "pinned": pinned }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.get_json::<Vec<SessionRow>>("/api/sessions").await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::ArchiveSession { session, archived } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/archive", encode_seg(&session));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "archived": archived }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else {
                            if let Ok(rows) =
                                c.get_json::<Vec<SessionRow>>("/api/sessions").await
                            {
                                emit(BackendEvent::SessionsLoaded(rows));
                            }
                            if let Ok(rows) = c
                                .get_json::<Vec<SnoozedSession>>("/api/sessions?snoozed=only")
                                .await
                            {
                                emit(BackendEvent::SnoozedSessionsLoaded(rows));
                            }
                        }
                    });
                }
            }

            BackendCmd::SnoozeSession { session, until } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/snooze", encode_seg(&session));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "until": until }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else {
                            if let Ok(rows) =
                                c.get_json::<Vec<SessionRow>>("/api/sessions").await
                            {
                                emit(BackendEvent::SessionsLoaded(rows));
                            }
                            if let Ok(rows) = c
                                .get_json::<Vec<SnoozedSession>>("/api/sessions?snoozed=only")
                                .await
                            {
                                emit(BackendEvent::SnoozedSessionsLoaded(rows));
                            }
                        }
                    });
                }
            }

            BackendCmd::RenameSession { session, title } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/title", encode_seg(&session));
                        if let Err(e) = c.post_json::<Value>(&path, json!({ "title": title })).await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.get_json::<Vec<SessionRow>>("/api/sessions").await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::SetSessionModel { session, pick } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/model", encode_seg(&session));
                        let body = serde_json::to_value(&pick).unwrap_or_else(|_| json!({}));
                        match c.post_json::<Value>(&path, body).await {
                            Ok(raw) => {
                                if let (Some(conf), Some(msg)) = (
                                    raw.get("confirmation").and_then(|v| v.as_str()),
                                    raw.get("message").and_then(|v| v.as_str()),
                                ) {
                                    emit(BackendEvent::ModelConfirmationNeeded {
                                        session_id: session,
                                        pick,
                                        confirmation: conf.to_owned(),
                                        message: msg.to_owned(),
                                    });
                                } else if let Ok(choice) = serde_json::from_value::<ModelChoice>(raw)
                                {
                                    emit(BackendEvent::SessionModelLoaded {
                                        session_id: session,
                                        choice,
                                    });
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadDefaultModel { force_refresh } => {
                if let Some(c) = creds.clone() {
                    spawn_default_model_load(c, emit.clone(), force_refresh);
                }
            }

            BackendCmd::SetDefaultModel { pick } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = serde_json::to_value(&pick).unwrap_or_else(|_| json!({}));
                        let _guard = c.default_model_lock.lock().await;
                        match c.post_json::<ModelChoice>("/api/model", body).await {
                            Ok(choice) => emit(BackendEvent::DefaultModelLoaded(choice)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::RefreshModelPicks => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Ok(picks) = c.get_json::<ModelPicks>("/api/model-picks").await {
                            emit(BackendEvent::ModelPicksLoaded(picks));
                        }
                    });
                }
            }

            BackendCmd::SaveModelPreset { preset } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = serde_json::to_value(&preset).unwrap_or_else(|_| json!({}));
                        match c
                            .post_json::<ModelPicks>("/api/model-picks/presets", body)
                            .await
                        {
                            Ok(picks) => {
                                emit(BackendEvent::ModelPicksLoaded(picks));
                                emit(BackendEvent::SettingsNotice("Preset saved".to_owned()));
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::RemoveModelPreset { id } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/model-picks/presets/{}/remove", encode_seg(&id));
                        match c.post_json::<ModelPicks>(&path, json!({})).await {
                            Ok(picks) => emit(BackendEvent::ModelPicksLoaded(picks)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::Search { query } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let path = {
                        let mut ser = url::form_urlencoded::Serializer::new(String::new());
                        ser.append_pair("q", &query);
                        format!("/api/search?{}", ser.finish())
                    };
                    spawn_task(async move {
                        match c.get_json::<Vec<SearchHit>>(&path).await {
                            Ok(hits) => emit(BackendEvent::SearchResults { query, hits }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::FetchPreview {
                url,
                request,
                thumbnail,
            } => {
                let creds = creds.clone();
                let emit = emit.clone();
                spawn_task(async move {
                    let bytes = fetch_chat_file(creds.as_deref(), &url, thumbnail).await;
                    emit(BackendEvent::PreviewFetched { request, bytes });
                });
            }

            BackendCmd::FetchFile { url } => {
                let creds = creds.clone();
                let emit = emit.clone();
                spawn_task(async move {
                    if let Some(bytes) = fetch_chat_file(creds.as_deref(), &url, false).await {
                        emit(BackendEvent::FileFetched { url, bytes });
                    } else {
                        emit(BackendEvent::FileFailed { url });
                    }
                });
            }

            BackendCmd::SignOut => {
                if let Some(handle) = ws_abort.take() {
                    handle.stop();
                }
                ws_out = None;
                dictation_gen = dictation_gen.wrapping_add(1);
                dictation_tick_gen.store(dictation_gen, std::sync::atomic::Ordering::Release);
                if let Some(rec) = dictation_recorder.take() {
                    rec.cancel();
                }
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                if let Some(tx) = dictation_poll_cancel.take() {
                    let _ = tx.send(());
                }
                dictation_poll_models = false;
                if let Some(tx) = release_poll_stop.take() {
                    let _ = tx.send(());
                }
                release_poll_wake = None;
                if let Some(tx) = load_poll_stop.take() {
                    let _ = tx.send(());
                }
                release_check_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                release_update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                if let Some(c) = creds.take() {
                    let _ = c.post_json::<Value>("/api/logout", json!({})).await;
                }
                emit(BackendEvent::SignedOut);
            }

            // ── Groups ──────────────────────────────────────────────────────
            BackendCmd::LoadGroups => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json::<Vec<ChatGroup>>("/api/groups").await {
                            Ok(groups) => emit(BackendEvent::GroupsLoaded(groups)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadGroupOverview { group } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/groups/{}", encode_seg(&group));
                        match c.get_json::<GroupOverviewData>(&path).await {
                            Ok(data) => emit(BackendEvent::GroupOverviewLoaded {
                                group,
                                data: Box::new(data),
                            }),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(error) => emit(BackendEvent::GroupOverviewFailed { group, error }),
                        }
                    });
                }
            }

            BackendCmd::ArchiveIdleInGroup { group, dry_run } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/groups/{}/archive-idle", encode_seg(&group));
                        match c
                            .post_json::<GroupArchiveIdleResult>(&path, json!({ "dry_run": dry_run }))
                            .await
                        {
                            Ok(result) => {
                                emit(BackendEvent::GroupArchiveIdleResult {
                                    group: group.clone(),
                                    result,
                                });
                                if !dry_run {
                                    let ov_path = format!("/api/groups/{}", encode_seg(&group));
                                    if let Ok(data) =
                                        c.get_json::<GroupOverviewData>(&ov_path).await
                                    {
                                        emit(BackendEvent::GroupOverviewLoaded {
                                            group,
                                            data: Box::new(data),
                                        });
                                    }
                                    if let Ok(rows) =
                                        c.get_json::<Vec<SessionRow>>("/api/sessions").await
                                    {
                                        emit(BackendEvent::SessionsLoaded(rows));
                                    }
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadMiniThread { session, since } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let since = since.filter(|&s| s > 0);
                        match fetch_session_page(&c, &session, since).await {
                            Ok(opened) => emit(BackendEvent::MiniThreadLoaded {
                                session,
                                opened: Box::new(opened),
                                since,
                            }),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(error) => emit(BackendEvent::MiniThreadFailed { session, error }),
                        }
                    });
                }
            }

            BackendCmd::SendMiniMessage {
                session,
                group,
                text,
                files,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let mut form = reqwest::multipart::Form::new().text("text", text);
                        for file in files {
                            match file {
                                UploadFile::Bytes { name, bytes } => {
                                    let part =
                                        reqwest::multipart::Part::bytes(bytes).file_name(name);
                                    form = form.part("file", part);
                                }
                                UploadFile::Handle(handle) => match handle.read().await {
                                    Ok(bytes) => {
                                        let name = if handle.name().is_empty() {
                                            "attachment".to_owned()
                                        } else {
                                            handle.name().to_owned()
                                        };
                                        let part = reqwest::multipart::Part::bytes(bytes)
                                            .file_name(name);
                                        form = form.part("file", part);
                                    }
                                    Err(e) => {
                                        emit(BackendEvent::Error(format!(
                                            "Could not read attachment {}: {e}",
                                            handle.name()
                                        )));
                                        return;
                                    }
                                },
                                UploadFile::Path(path) => {
                                    #[cfg(not(target_arch = "wasm32"))]
                                    if let Ok(bytes) = tokio::fs::read(&path).await {
                                        let name = path
                                            .file_name()
                                            .and_then(|n| n.to_str())
                                            .unwrap_or("attachment")
                                            .to_owned();
                                        let part =
                                            reqwest::multipart::Part::bytes(bytes).file_name(name);
                                        form = form.part("file", part);
                                    }
                                    #[cfg(target_arch = "wasm32")]
                                    let _ = path;
                                }
                            }
                        }
                        let endpoint =
                            format!("/api/sessions/{}/messages", encode_seg(&session));
                        match c.post(&endpoint).multipart(form).send().await {
                            Ok(r) => {
                                let status = r.status();
                                let body = r.text().await.unwrap_or_default();
                                if status.as_u16() == 401 {
                                    emit(BackendEvent::SignedOut);
                                } else if !status.is_success() {
                                    emit(BackendEvent::Error(extract_error(
                                        &body,
                                        status.as_u16(),
                                    )));
                                } else {
                                    if let Ok(opened) =
                                        fetch_session_page(&c, &session, None).await
                                    {
                                        emit(BackendEvent::MiniThreadLoaded {
                                            session,
                                            opened: Box::new(opened),
                                            since: None,
                                        });
                                    }
                                    let ov_path = format!("/api/groups/{}", encode_seg(&group));
                                    if let Ok(data) =
                                        c.get_json::<GroupOverviewData>(&ov_path).await
                                    {
                                        emit(BackendEvent::GroupOverviewLoaded {
                                            group,
                                            data: Box::new(data),
                                        });
                                    }
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(format!("Send failed: {e}"))),
                        }
                    });
                }
            }

            BackendCmd::CreateGroup {
                name,
                assign_session,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .post_json::<ChatGroup>("/api/groups", json!({ "name": name }))
                            .await
                        {
                            Ok(made) => {
                                if let Some(session) = assign_session {
                                    let path =
                                        format!("/api/sessions/{}/group", encode_seg(&session));
                                    if let Err(e) = c
                                        .post_json::<Value>(&path, json!({ "group": made.id }))
                                        .await
                                    {
                                        emit(BackendEvent::Error(e));
                                    }
                                }
                                if let Ok(rows) =
                                    c.get_json::<Vec<SessionRow>>("/api/sessions").await
                                {
                                    emit(BackendEvent::SessionsLoaded(rows));
                                }
                                if let Ok(groups) =
                                    c.get_json::<Vec<ChatGroup>>("/api/groups").await
                                {
                                    emit(BackendEvent::GroupsLoaded(groups));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetSessionGroup { session, group } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/sessions/{}/group", encode_seg(&session));
                        if let Err(e) = c.post_json::<Value>(&path, json!({ "group": group })).await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.get_json::<Vec<SessionRow>>("/api/sessions").await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::UpdateGroup { group, body } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/groups/{}", encode_seg(&group));
                        if let Err(e) = c.post_json::<Value>(&path, body).await {
                            emit(BackendEvent::Error(e));
                        } else {
                            if let Ok(rows) = c.get_json::<Vec<SessionRow>>("/api/sessions").await {
                                emit(BackendEvent::SessionsLoaded(rows));
                            }
                            if let Ok(data) = c.get_json::<GroupOverviewData>(&path).await {
                                emit(BackendEvent::GroupOverviewLoaded {
                                    group,
                                    data: Box::new(data),
                                });
                            }
                        }
                    });
                }
            }

            BackendCmd::DeleteGroup { group } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/groups/{}/remove", encode_seg(&group));
                        if let Err(e) = c.post_json::<Value>(&path, json!({})).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.get_json::<Vec<SessionRow>>("/api/sessions").await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::ArchiveGroup { group, sessions } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        for session in sessions {
                            let path = format!("/api/sessions/{}/archive", encode_seg(&session));
                            let _ = c
                                .post_json::<Value>(&path, json!({ "archived": true }))
                                .await;
                        }
                        let del = format!("/api/groups/{}/remove", encode_seg(&group));
                        let _ = c.post_json::<Value>(&del, json!({})).await;
                        if let Ok(rows) = c.get_json::<Vec<SessionRow>>("/api/sessions").await {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            // ── Settings: General / Account / Nako ──────────────────────────
            BackendCmd::SetName { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .post_json::<Value>("/api/me/name", json!({ "name": name }))
                            .await
                        {
                            Ok(v) => {
                                let saved = v
                                    .get("name")
                                    .and_then(|s| s.as_str())
                                    .unwrap_or(&name)
                                    .to_owned();
                                emit(BackendEvent::NameSaved(saved));
                                emit(BackendEvent::SettingsNotice("Name saved".to_owned()));
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadPasskeys => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json::<Vec<Passkey>>("/api/passkeys").await {
                            Ok(keys) => emit(BackendEvent::PasskeysLoaded(keys)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            #[cfg(target_arch = "wasm32")]
            BackendCmd::EnablePush => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match enable_push(&c).await {
                            Ok(()) => emit(BackendEvent::SettingsNotice(
                                "Notifications are on".to_owned(),
                            )),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            #[cfg(target_os = "android")]
            BackendCmd::TestWake => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.post_json::<Value>("/api/wake/test", json!({})).await {
                            emit(BackendEvent::Error(e));
                        }
                    });
                }
            }

            BackendCmd::RemovePasskey { id } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/passkeys/{}/remove", encode_seg(&id));
                        if let Err(e) = c.post_json::<Value>(&path, json!({})).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(keys) = c.get_json::<Vec<Passkey>>("/api/passkeys").await {
                            emit(BackendEvent::PasskeysLoaded(keys));
                        }
                    });
                }
            }

            BackendCmd::LoadProfiles => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json::<ProfilesState>("/api/profile").await {
                            Ok(p) => emit(BackendEvent::ProfilesLoaded(p)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetProfile { profile } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let dict_tx = dict_tx.clone();
                    spawn_task(async move {
                        match c
                            .post_json::<ProfilesState>("/api/profile", json!({ "profile": profile }))
                            .await
                        {
                            Ok(p) => {
                                emit(BackendEvent::ProfilesLoaded(p));
                                spawn_initial_loads(c, emit, dict_tx);
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadSlackJudge => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json_status::<ModelChoice>("/api/slack-judge").await {
                            Ok(choice) => emit(BackendEvent::SlackJudgeLoaded(Some(choice))),
                            Err((404, _)) => emit(BackendEvent::SlackJudgeLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetSlackJudge { pick } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = serde_json::to_value(&pick).unwrap_or_else(|_| json!({}));
                        match c.post_json::<ModelChoice>("/api/slack-judge", body).await {
                            Ok(choice) => emit(BackendEvent::SlackJudgeLoaded(Some(choice))),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadVoice => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json_status::<VoiceSettings>("/api/voice").await {
                            Ok(v) => emit(BackendEvent::VoiceLoaded(Some(v))),
                            Err((404, _)) => emit(BackendEvent::VoiceLoaded(None)),
                            Err((_, _)) => emit(BackendEvent::VoiceLoaded(None)),
                        }
                    });
                }
            }

            BackendCmd::SetVoiceActive { id } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .post_json::<VoiceSettings>("/api/voice/active", json!({ "id": id }))
                            .await
                        {
                            Ok(v) => emit(BackendEvent::VoiceLoaded(Some(v))),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetVoiceSpeed { speed } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .post_json::<VoiceSettings>(
                                "/api/voice/speed",
                                json!({ "speed": speed }),
                            )
                            .await
                        {
                            Ok(v) => emit(BackendEvent::VoiceLoaded(Some(v))),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadDictation { include_models } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let dict_tx = dict_tx.clone();
                    spawn_task(async move {
                        let path = if include_models {
                            "/api/dictation?models=1"
                        } else {
                            "/api/dictation"
                        };
                        match c.get_json_status::<DictationState>(path).await {
                            Ok(st) => {
                                let preparing = st.is_preparing();
                                emit(BackendEvent::DictationLoaded(Some(st)));
                                let _ = dict_tx.send(DictationWorkerMsg::StateFetched {
                                    preparing,
                                    include_models,
                                });
                            }
                            Err((404, _)) => emit(BackendEvent::DictationLoaded(None)),
                            Err((_, _)) => emit(BackendEvent::DictationLoaded(None)),
                        }
                    });
                }
            }

            BackendCmd::UpdateDictation { update } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let dict_tx = dict_tx.clone();
                    spawn_task(async move {
                        let body = serde_json::to_value(&update).unwrap_or_else(|_| json!({}));
                        match c.post_json::<DictationState>("/api/dictation", body).await {
                            Ok(st) => {
                                let preparing = st.is_preparing();
                                emit(BackendEvent::DictationLoaded(Some(st)));
                                let _ = dict_tx.send(DictationWorkerMsg::StateFetched {
                                    preparing,
                                    include_models: false,
                                });
                            }
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::StartDictation => {
                dictation_gen = dictation_gen.wrapping_add(1);
                let generation = dictation_gen;
                dictation_tick_gen.store(generation, std::sync::atomic::Ordering::Release);
                if let Some(rec) = dictation_recorder.take() {
                    rec.cancel();
                }
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                let dict_tx_start = dict_tx.clone();
                let emit_tick = emit.clone();
                let tick_gen = dictation_tick_gen.clone();
                spawn_task(async move {
                    let on_tick: std::sync::Arc<dyn Fn(u32, f32) + Send + Sync> =
                        std::sync::Arc::new(move |elapsed_secs, level| {
                            if tick_gen.load(std::sync::atomic::Ordering::Acquire) == generation {
                                emit_tick(BackendEvent::DictationRecordingTick {
                                    elapsed_secs,
                                    level,
                                });
                            }
                        });
                    let res = ActiveRecorder::start(on_tick).await;
                    let _ = dict_tx_start.send(DictationWorkerMsg::Started { generation, res });
                });
            }

            BackendCmd::CancelDictation => {
                dictation_gen = dictation_gen.wrapping_add(1);
                dictation_tick_gen.store(dictation_gen, std::sync::atomic::Ordering::Release);
                if let Some(rec) = dictation_recorder.take() {
                    rec.cancel();
                }
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                emit(BackendEvent::DictationCancelled);
            }

            BackendCmd::FinishDictation => {
                let Some(rec) = dictation_recorder.take() else {
                    emit(BackendEvent::DictationCancelled);
                    continue;
                };
                dictation_gen = dictation_gen.wrapping_add(1);
                dictation_tick_gen.store(dictation_gen, std::sync::atomic::Ordering::Release);
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                let Some(c) = creds.clone() else {
                    rec.cancel();
                    emit(BackendEvent::DictationFailed("Not connected to Portal".to_owned()));
                    continue;
                };
                emit(BackendEvent::DictationTranscribing);
                let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
                dictation_transcribe_cancel = Some(cancel_tx);
                let emit_done = emit.clone();
                spawn_task(async move {
                    let work = async move {
                        let wav = rec.finish().await?;
                        c.post_wav("/api/dictation/transcribe", wav).await
                    };
                    let work = std::pin::pin!(work);
                    let cancel = std::pin::pin!(cancel_rx);
                    if let futures_util::future::Either::Left((res, _)) =
                        futures_util::future::select(work, cancel).await
                    {
                        match res {
                            Ok(done) => emit_done(BackendEvent::DictationTranscript(done.transcript)),
                            Err(e) if e == "401" => emit_done(BackendEvent::SignedOut),
                            Err(e) => emit_done(BackendEvent::DictationFailed(e)),
                        }
                    }
                });
            }

            #[cfg(test)]
            BackendCmd::TranscribeWav { wav } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        emit(BackendEvent::DictationTranscribing);
                        match c.post_wav("/api/dictation/transcribe", wav).await {
                            Ok(done) => emit(BackendEvent::DictationTranscript(done.transcript)),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::DictationFailed(e)),
                        }
                    });
                }
            }

            // ── Settings: Errors / Timings / Usage / Logs ───────────────────
            BackendCmd::LoadErrors { before, shell } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let append = before.is_some();
                    spawn_task(async move {
                        let path = {
                            let mut ser = url::form_urlencoded::Serializer::new(String::new());
                            if let Some(b) = before {
                                ser.append_pair("before", &b.to_string());
                            }
                            if !shell {
                                ser.append_pair("shell", "0");
                            }
                            let q = ser.finish();
                            if q.is_empty() {
                                "/api/errors".to_owned()
                            } else {
                                format!("/api/errors?{q}")
                            }
                        };
                        match c.get_json::<ErrorPage>(&path).await {
                            Ok(page) => emit(BackendEvent::ErrorsLoaded { page, append }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadTimings { session, before } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let append = before.is_some();
                    spawn_task(async move {
                        let path = {
                            let mut ser = url::form_urlencoded::Serializer::new(String::new());
                            if let Some(ref s) = session {
                                ser.append_pair("session", s);
                            }
                            if let Some(b) = before {
                                ser.append_pair("before", &b.to_string());
                            }
                            let q = ser.finish();
                            if q.is_empty() {
                                "/api/timings".to_owned()
                            } else {
                                format!("/api/timings?{q}")
                            }
                        };
                        match c.get_json::<TimingsPage>(&path).await {
                            Ok(page) => emit(BackendEvent::TimingsLoaded {
                                session,
                                page,
                                append,
                            }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadTurnTimeline { turn_id } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/timings/{turn_id}");
                        match c.get_json::<TurnTimeline>(&path).await {
                            Ok(tl) => emit(BackendEvent::TurnTimelineLoaded(tl)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadUsage => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json_status::<UsageData>("/api/usage").await {
                            Ok(u) => emit(BackendEvent::UsageLoaded(Some(u))),
                            Err((404, _)) => emit(BackendEvent::UsageLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::RedeemUsageReset {
                provider,
                account,
                grant,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let mut body = json!({
                            "provider": provider,
                            "account": account,
                            "force": true,
                        });
                        if !grant.is_empty() {
                            body["grant"] = json!(grant);
                        }
                        match c.post_json::<UsageData>("/api/usage/reset", body).await {
                            Ok(u) => {
                                emit(BackendEvent::UsageLoaded(Some(u)));
                                emit(BackendEvent::SettingsNotice("Usage reset applied".to_owned()));
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadGatewayLog {
                platform,
                kind,
                text,
                to_nako,
                before,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let append = before.is_some();
                    spawn_task(async move {
                        let path = {
                            let mut ser = url::form_urlencoded::Serializer::new(String::new());
                            if let Some(ref p) = platform
                                && !p.is_empty()
                            {
                                ser.append_pair("platform", p);
                            }
                            if let Some(ref k) = kind
                                && !k.is_empty()
                            {
                                ser.append_pair("kind", k);
                            }
                            if let Some(ref t) = text
                                && !t.trim().is_empty()
                            {
                                ser.append_pair("text", t.trim());
                            }
                            if to_nako {
                                ser.append_pair("to", "nako");
                            }
                            if let Some(b) = before {
                                ser.append_pair("before", &b.to_string());
                            }
                            let q = ser.finish();
                            if q.is_empty() {
                                "/api/gateway/log".to_owned()
                            } else {
                                format!("/api/gateway/log?{q}")
                            }
                        };
                        match c.get_json::<GatewayLogPage>(&path).await {
                            Ok(page) => emit(BackendEvent::GatewayLogLoaded { page, append }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            // ── Settings: Providers, Secrets, MCP, Desktops, Environments ───
            BackendCmd::LoadProviders => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json_status::<Vec<ProviderInfo>>("/api/providers").await {
                            Ok(list) => emit(BackendEvent::ProvidersLoaded(Some(list))),
                            Err((404, _)) => emit(BackendEvent::ProvidersLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetProviderKey { slug, value } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/providers/{}/key", encode_seg(&slug));
                        match c
                            .post_json::<Value>(&path, json!({ "value": value }))
                            .await
                        {
                            Ok(_) => {
                                emit(BackendEvent::SettingsNotice("API key saved".to_owned()));
                                if let Ok(list) =
                                    c.get_json::<Vec<ProviderInfo>>("/api/providers").await
                                {
                                    emit(BackendEvent::ProvidersLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::RemoveProviderKey { slug } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/providers/{}/remove", encode_seg(&slug));
                        match c.post_json::<Value>(&path, json!({})).await {
                            Ok(_) => {
                                if slug.starts_with("custom-") {
                                    spawn_default_model_load(c.clone(), emit.clone(), false);
                                }
                                if let Ok(list) =
                                    c.get_json::<Vec<ProviderInfo>>("/api/providers").await
                                {
                                    emit(BackendEvent::ProvidersLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SaveCustomProvider { form, body } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.post_json::<Value>("/api/providers/custom", body).await {
                            Ok(_) => {
                                emit(BackendEvent::CustomProviderSaved(form, Ok(())));
                                if let Ok(list) =
                                    c.get_json::<Vec<ProviderInfo>>("/api/providers").await
                                {
                                    emit(BackendEvent::ProvidersLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::CustomProviderSaved(form, Err(e))),
                        }
                    });
                }
            }

            BackendCmd::LoadProviderIcon { form, handle } => {
                let emit = emit.clone();
                spawn_task(async move {
                    let res = match handle.read().await {
                        Ok(bytes) => crate::model::provider_icon_png(&bytes),
                        Err(e) => Err(format!("Could not read the file: {e}")),
                    };
                    emit(BackendEvent::ProviderIconLoaded(form, res));
                });
            }

            BackendCmd::RemoveProviderAccount { slug, account } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!(
                            "/api/providers/{}/accounts/{}/remove",
                            encode_seg(&slug),
                            encode_seg(&account)
                        );
                        match c.post_json::<Value>(&path, json!({})).await {
                            Ok(_) => {
                                if let Ok(list) =
                                    c.get_json::<Vec<ProviderInfo>>("/api/providers").await
                                {
                                    emit(BackendEvent::ProvidersLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadSecrets => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json_status::<Vec<SecretInfo>>("/api/secrets").await {
                            Ok(list) => emit(BackendEvent::SecretsLoaded(Some(list))),
                            Err((404, _)) => emit(BackendEvent::SecretsLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::RevealSecret { name, copy } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/secrets/{}", encode_seg(&name));
                        match c.get_json::<Value>(&path).await {
                            Ok(v) => {
                                let value = v
                                    .get("value")
                                    .and_then(|s| s.as_str())
                                    .unwrap_or("")
                                    .to_owned();
                                emit(BackendEvent::SecretRevealed { name, value, copy });
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SaveSecret { name, value, note } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/secrets/{}", encode_seg(&name));
                        let body = if note.is_empty() {
                            json!({ "value": value })
                        } else {
                            json!({ "value": value, "note": note })
                        };
                        match c.post_json::<Value>(&path, body).await {
                            Ok(_) => {
                                emit(BackendEvent::SettingsNotice(format!("{name} saved")));
                                if let Ok(list) =
                                    c.get_json::<Vec<SecretInfo>>("/api/secrets").await
                                {
                                    emit(BackendEvent::SecretsLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::RemoveSecret { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/secrets/{}/remove", encode_seg(&name));
                        match c.post_json::<Value>(&path, json!({})).await {
                            Ok(_) => {
                                if let Ok(list) =
                                    c.get_json::<Vec<SecretInfo>>("/api/secrets").await
                                {
                                    emit(BackendEvent::SecretsLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadModules => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json_status::<Vec<ModuleInfo>>("/api/modules").await {
                            Ok(list) => emit(BackendEvent::ModulesLoaded(Some(list))),
                            Err((404, _)) => emit(BackendEvent::ModulesLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetModule {
                name,
                enabled,
                settings,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/modules/{}", encode_seg(&name));
                        let mut body = Map::new();
                        if let Some(enabled) = enabled {
                            body.insert("enabled".into(), json!(enabled));
                        }
                        let from_form = settings.is_some();
                        if let Some(settings) = settings {
                            body.insert("settings".into(), Value::Object(settings));
                        }
                        match c.post_json::<Vec<ModuleInfo>>(&path, Value::Object(body)).await {
                            Ok(list) if from_form => emit(BackendEvent::ModuleSaved { name, list }),
                            Ok(list) => emit(BackendEvent::ModulesLoaded(Some(list))),
                            Err(error) => emit(BackendEvent::ModuleSaveFailed {
                                name,
                                turning_on: enabled == Some(true),
                                error,
                            }),
                        }
                    });
                }
            }

            BackendCmd::LoadMcp => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json_status::<McpList>("/api/mcp").await {
                            Ok(list) => emit(BackendEvent::McpLoaded(Some(list))),
                            Err((404, _)) => emit(BackendEvent::McpLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadMcpCatalog => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json::<Vec<McpCatalogEntry>>("/api/mcp/catalog").await {
                            Ok(entries) => emit(BackendEvent::McpCatalogLoaded(entries)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetMcpEnabled { name, enabled } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/mcp/servers/{}/enabled", encode_seg(&name));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "enabled": enabled }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(list) = c.get_json::<McpList>("/api/mcp").await {
                            emit(BackendEvent::McpLoaded(Some(list)));
                        }
                    });
                }
            }

            BackendCmd::TestMcp { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/mcp/servers/{}/test", encode_seg(&name));
                        match c.post_json::<McpTestResult>(&path, json!({})).await {
                            Ok(result) => emit(BackendEvent::McpTested { name, result }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetMcpTools { name, tools, on } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/mcp/servers/{}/tools", encode_seg(&name));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "tools": tools, "on": on }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else {
                            emit(BackendEvent::SettingsNotice(format!(
                                "Updated tools for {name}"
                            )));
                        }
                    });
                }
            }

            BackendCmd::RemoveMcp { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/mcp/servers/{}/remove", encode_seg(&name));
                        if let Err(e) = c.post_json::<Value>(&path, json!({})).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(list) = c.get_json::<McpList>("/api/mcp").await {
                            emit(BackendEvent::McpLoaded(Some(list)));
                        }
                    });
                }
            }

            BackendCmd::InstallMcpCatalog { name, env } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/mcp/catalog/{}/install", encode_seg(&name));
                        match c.post_json::<Value>(&path, json!({ "env": env })).await {
                            Ok(_) => {
                                emit(BackendEvent::SettingsNotice(format!("Installed {name}")));
                                if let Ok(list) = c.get_json::<McpList>("/api/mcp").await {
                                    emit(BackendEvent::McpLoaded(Some(list)));
                                }
                                if let Ok(cat) =
                                    c.get_json::<Vec<McpCatalogEntry>>("/api/mcp/catalog").await
                                {
                                    emit(BackendEvent::McpCatalogLoaded(cat));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::AddCustomMcp {
                name,
                url,
                command,
                args,
                token,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let mut body = json!({ "name": name });
                        if let Some(u) = url
                            && !u.trim().is_empty()
                        {
                            body["url"] = json!(u.trim());
                        }
                        if let Some(cmd) = command
                            && !cmd.trim().is_empty()
                        {
                            body["command"] = json!(cmd.trim());
                            if !args.is_empty() {
                                body["args"] = json!(args);
                            }
                        }
                        if let Some(t) = token
                            && !t.trim().is_empty()
                        {
                            body["token"] = json!(t.trim());
                        }
                        match c.post_json::<Value>("/api/mcp/servers", body).await {
                            Ok(_) => {
                                emit(BackendEvent::SettingsNotice(format!("Added {name}")));
                                if let Ok(list) = c.get_json::<McpList>("/api/mcp").await {
                                    emit(BackendEvent::McpLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadDesktops => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json::<Vec<DesktopInfo>>("/api/desktops").await {
                            Ok(rows) => emit(BackendEvent::DesktopsLoaded(rows)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::CreateDesktop { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c
                            .post_json_timeout::<Value>(
                                "/api/desktops",
                                json!({ "name": name }),
                                Some(60),
                            )
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else {
                            match c.get_json::<Vec<DesktopInfo>>("/api/desktops").await {
                                Ok(rows) => emit(BackendEvent::DesktopsLoaded(rows)),
                                Err(e) => emit(BackendEvent::Error(e)),
                            }
                        }
                    });
                }
            }

            BackendCmd::DesktopAction { name, action } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/desktops/{}/{}", encode_seg(&name), action);
                        let timeout = (action == "start").then_some(60);
                        if let Err(e) = c.post_json_timeout::<Value>(&path, json!({}), timeout).await
                        {
                            emit(BackendEvent::Error(e));
                        } else {
                            match c.get_json::<Vec<DesktopInfo>>("/api/desktops").await {
                                Ok(rows) => emit(BackendEvent::DesktopsLoaded(rows)),
                                Err(e) => emit(BackendEvent::Error(e)),
                            }
                        }
                    });
                }
            }

            BackendCmd::LoadEnvironments => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .get_json_status::<EnvironmentsData>("/api/environments")
                            .await
                        {
                            Ok(data) => emit(BackendEvent::EnvironmentsLoaded(Some(data))),
                            Err((404, _)) => emit(BackendEvent::EnvironmentsLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::StopEnvironment { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = format!("/api/environments/{}/stop", encode_seg(&name));
                        if let Err(e) = c.post_json::<Value>(&path, json!({})).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(data) =
                            c.get_json::<EnvironmentsData>("/api/environments").await
                        {
                            emit(BackendEvent::EnvironmentsLoaded(Some(data)));
                        }
                    });
                }
            }

            // ── Docs ────────────────────────────────────────────────────────
            BackendCmd::LoadDocsList => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.get_json::<DocsListResponse>("/api/docs").await {
                            Ok(list) => emit(BackendEvent::DocsListLoaded(list)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SearchDocs { query } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = {
                            let mut ser = url::form_urlencoded::Serializer::new(String::new());
                            ser.append_pair("q", &query);
                            ser.append_pair("limit", "30");
                            format!("/api/docs/search?{}", ser.finish())
                        };
                        match c.get_json::<DocsSearchResponse>(&path).await {
                            Ok(res) => emit(BackendEvent::DocsSearchLoaded(res)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadDocItem { id, tab } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let path = {
                            let mut ser = url::form_urlencoded::Serializer::new(String::new());
                            ser.append_pair("id", &id);
                            if let Some(ref t) = tab
                                && !t.is_empty()
                            {
                                ser.append_pair("tab", t);
                            }
                            format!("/api/docs/item?{}", ser.finish())
                        };
                        match c.get_json::<DocContentResponse>(&path).await {
                            Ok(doc) => emit(BackendEvent::DocContentLoaded(doc)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }
            BackendCmd::StartAutoUpdater => {
                #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
                if !auto_updater_started && !updater::auto_update_disabled() {
                    auto_updater_started = true;
                    let emit = emit.clone();
                    let busy = update_busy.clone();
                    let installing = install_in_flight.clone();
                    let staged = staged_update.clone();
                    spawn_task(async move {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        loop {
                            run_app_update_check(
                                false,
                                emit.clone(),
                                busy.clone(),
                                installing.clone(),
                                staged.clone(),
                            )
                            .await;
                            tokio::time::sleep(Duration::from_secs(15 * 60)).await;
                        }
                    });
                }
            }
            BackendCmd::CheckAppUpdate { manual } => {
                #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
                {
                    let emit = emit.clone();
                    let busy = update_busy.clone();
                    let installing = install_in_flight.clone();
                    let staged = staged_update.clone();
                    spawn_task(async move {
                        run_app_update_check(manual, emit, busy, installing, staged).await;
                    });
                }
                #[cfg(any(target_arch = "wasm32", target_os = "android"))]
                let _ = manual;
            }
            BackendCmd::InstallAppUpdate {
                staged_path,
                version,
                update_server_first,
            } => {
                #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
                {
                    if install_in_flight.swap(true, std::sync::atomic::Ordering::AcqRel) {
                        continue;
                    }
                    let emit = emit.clone();
                    let c = creds.clone();
                    let wake = release_poll_wake.clone();
                    let update_gen = release_update_gen.clone();
                    let installing = install_in_flight.clone();
                    spawn_task(async move {
                        emit(BackendEvent::AppUpdate(AppUpdateState::Installing {
                            version: version.clone(),
                        }));
                        let mut waited_for_server = false;
                        if update_server_first
                            && let Some(c) = c
                        {
                            update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                            match c
                                .post_json::<ServerReleaseState>("/api/release/update", json!({}))
                                .await
                            {
                                Ok(rel) => {
                                    update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                                    let server_updating = rel.updating;
                                    if server_updating
                                        && let Some(ref w) = wake
                                    {
                                        let _ = w.send(ReleasePollWake::Updating {
                                            from: rel.installed.clone(),
                                        });
                                    }
                                    emit(BackendEvent::ServerReleaseUpdateError(None));
                                    emit(BackendEvent::ServerReleaseLoaded(Some(rel)));
                                    if server_updating {
                                        wait_for_server_release_update(
                                            &c,
                                            Duration::from_millis(SERVER_UPDATE_WAIT_POLL_MS),
                                            Duration::from_secs(SERVER_UPDATE_WAIT_MAX_SECS),
                                        )
                                        .await;
                                        waited_for_server = true;
                                    }
                                }
                                Err(e) if e != "401" => {
                                    emit(BackendEvent::ServerReleaseUpdateError(Some(e)));
                                }
                                Err(_) => {}
                            }
                        }
                        if !waited_for_server {
                            // Give the UI one beat to paint the "Updating" overlay before swap + quit.
                            tokio::time::sleep(Duration::from_millis(120)).await;
                        }
                        let path = PathBuf::from(staged_path);
                        let res = tokio::task::spawn_blocking(move || {
                            updater::prepare_update_relaunch(&path)
                        })
                        .await
                        .map_err(|e| format!("Updater task failed: {e}"))
                        .and_then(|inner| inner);
                        match res {
                            Ok(()) => emit(BackendEvent::QuitForUpdate),
                            Err(msg) => {
                                installing.store(false, std::sync::atomic::Ordering::Release);
                                emit(BackendEvent::AppUpdate(AppUpdateState::Error(msg)));
                            }
                        }
                    });
                }
                #[cfg(any(target_arch = "wasm32", target_os = "android"))]
                let _ = (staged_path, version, update_server_first);
            }
            BackendCmd::CheckServerRelease => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let wake = release_poll_wake.clone();
                    let check_gen = release_check_gen.clone();
                    let update_gen = release_update_gen.clone();
                    let my_gen = check_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
                    let start_update_gen = update_gen.load(std::sync::atomic::Ordering::Acquire);
                    spawn_task(async move {
                        emit(BackendEvent::ServerReleaseCheckStatus(
                            ReleaseCheckStatus::Checking,
                        ));
                        let result_status = match c
                            .get_json_status::<ServerReleaseState>("/api/release?check=1")
                            .await
                        {
                            Ok(rel) => {
                                let available = rel.available;
                                if update_gen.load(std::sync::atomic::Ordering::Acquire)
                                    == start_update_gen
                                {
                                    if rel.updating
                                        && let Some(ref w) = wake
                                    {
                                        let _ = w.send(ReleasePollWake::Updating {
                                            from: rel.installed.clone(),
                                        });
                                    }
                                    emit(BackendEvent::ServerReleaseLoaded(Some(rel)));
                                }
                                if available {
                                    ReleaseCheckStatus::Idle
                                } else {
                                    ReleaseCheckStatus::Latest
                                }
                            }
                            Err((404, _)) => {
                                if update_gen.load(std::sync::atomic::Ordering::Acquire)
                                    == start_update_gen
                                {
                                    emit(BackendEvent::ServerReleaseLoaded(None));
                                }
                                ReleaseCheckStatus::Idle
                            }
                            Err((401, _)) => {
                                emit(BackendEvent::SignedOut);
                                ReleaseCheckStatus::Idle
                            }
                            Err(_) => ReleaseCheckStatus::Error,
                        };
                        emit(BackendEvent::ServerReleaseCheckStatus(result_status));
                        if result_status != ReleaseCheckStatus::Idle {
                            let (_tx, mut rx) = tokio::sync::oneshot::channel();
                            let _ = sleep_or_cancel(RELEASE_CHECK_SHOW_MS, &mut rx).await;
                            if check_gen.load(std::sync::atomic::Ordering::Acquire) == my_gen {
                                emit(BackendEvent::ServerReleaseCheckStatus(
                                    ReleaseCheckStatus::Idle,
                                ));
                            }
                        }
                    });
                }
            }
            BackendCmd::StartServerReleaseUpdate => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let wake = release_poll_wake.clone();
                    let update_gen = release_update_gen.clone();
                    update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                    spawn_task(async move {
                        match c
                            .post_json::<ServerReleaseState>("/api/release/update", json!({}))
                            .await
                        {
                            Ok(rel) => {
                                update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                                if rel.updating
                                    && let Some(ref w) = wake
                                {
                                    let _ = w.send(ReleasePollWake::Updating {
                                        from: rel.installed.clone(),
                                    });
                                }
                                emit(BackendEvent::ServerReleaseUpdateError(None));
                                emit(BackendEvent::ServerReleaseLoaded(Some(rel)));
                            }
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::ServerReleaseUpdateError(Some(e))),
                        }
                    });
                }
            }
        }
    }
}

#[cfg(target_arch = "wasm32")]
async fn passkey_sign_in(c: &SessionCreds) -> Result<(), String> {
    let options: Value = c.post_json("/api/login/options", json!({})).await?;
    let credential = crate::web_auth::get_credential(&options["publicKey"]).await?;
    let body = json!({ "challenge_id": options["challenge_id"], "credential": credential });
    c.post_json::<Value>("/api/login/finish", body).await.map(|_| ())
}

#[cfg(target_arch = "wasm32")]
async fn passkey_create(c: &SessionCreds, setup: Option<String>) -> Result<(), String> {
    let options: Value = c.post_json("/api/register/options", json!({ "setup": setup })).await?;
    let credential = crate::web_auth::create_credential(&options["publicKey"]).await?;
    let body = json!({
        "challenge_id": options["challenge_id"],
        "label": crate::web_auth::device_label(),
        "credential": credential,
    });
    c.post_json::<Value>("/api/register/finish", body).await.map(|_| ())
}

#[cfg(target_arch = "wasm32")]
async fn enable_push(c: &SessionCreds) -> Result<(), String> {
    let key: Value = c.get_json("/api/push/key").await?;
    if key["key"].is_null() {
        return Err("Notifications aren't set up on the server.".to_owned());
    }
    let subscription = crate::web_push::subscribe(&key["key"]).await?;
    c.post_json::<Value>("/api/push/subscribe", subscription).await.map(|_| ())
}

/// Keeps the footer's load alerts current while the app is on screen: memory and CPU every
/// 15 seconds when the install reports them, cache hit rates every minute.
async fn run_load_poll(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    mut machine_load: bool,
    looking: std::sync::Arc<std::sync::atomic::AtomicBool>,
    mut stop_rx: tokio::sync::oneshot::Receiver<()>,
) {
    let mut tick: u32 = 0;
    loop {
        if tick == 0 || looking.load(std::sync::atomic::Ordering::Acquire) {
            if machine_load {
                match c.get_json_status::<MachineLoad>("/api/machine-load").await {
                    Ok(load) => emit(BackendEvent::MachineLoadLoaded(Some(load))),
                    Err((404, _)) => {
                        machine_load = false;
                        emit(BackendEvent::MachineLoadLoaded(None));
                    }
                    Err(_) => {}
                }
            }
            if tick % LOAD_POLL_CACHE_EVERY == 0
                && let Ok(rates) = c.get_json::<CacheRates>("/api/model").await
            {
                emit(BackendEvent::CacheWarningsLoaded(rates.warnings()));
            }
            tick = tick.wrapping_add(1);
        }
        if sleep_or_cancel(LOAD_POLL_MS, &mut stop_rx).await {
            return;
        }
    }
}

async fn run_server_release_poll(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    dict_tx: mpsc::UnboundedSender<DictationWorkerMsg>,
    update_gen: std::sync::Arc<std::sync::atomic::AtomicU64>,
    mut stop_rx: tokio::sync::oneshot::Receiver<()>,
    mut wake_rx: mpsc::UnboundedReceiver<ReleasePollWake>,
) {
    let mut running_from: Option<String> = None;
    let mut updating = false;
    loop {
        let seq = update_gen.load(std::sync::atomic::Ordering::Acquire);
        match c.get_json_status::<ServerReleaseState>("/api/release").await {
            Ok(rel) => {
                if update_gen.load(std::sync::atomic::Ordering::Acquire) == seq {
                    if rel.updating {
                        updating = true;
                        if running_from.is_none() {
                            running_from = Some(rel.installed.clone().unwrap_or_default());
                        }
                    } else {
                        updating = false;
                        if let Some(from) = running_from.take()
                            && rel.installed.as_deref() != Some(from.as_str())
                        {
                            spawn_initial_loads(c.clone(), emit.clone(), dict_tx.clone());
                        }
                    }
                    emit(BackendEvent::ServerReleaseLoaded(Some(rel)));
                }
            }
            Err((404, _)) => {
                if update_gen.load(std::sync::atomic::Ordering::Acquire) == seq {
                    emit(BackendEvent::ServerReleaseLoaded(None));
                    return;
                }
            }
            Err((401, _)) => {
                emit(BackendEvent::SignedOut);
                return;
            }
            Err(_) => {
                // Transient errors are expected while the portal restarts during an update.
            }
        }

        let delay_ms = if updating || running_from.is_some() {
            RELEASE_POLL_UPDATING_MS
        } else {
            RELEASE_POLL_IDLE_MS
        };

        let woke = {
            let sleep_fut = std::pin::pin!(sleep_or_cancel(delay_ms, &mut stop_rx));
            let wake_fut = std::pin::pin!(wake_rx.recv());
            match futures_util::future::select(sleep_fut, wake_fut).await {
                futures_util::future::Either::Left((true, _)) => return,
                futures_util::future::Either::Left((false, _)) => None,
                futures_util::future::Either::Right((Some(wake), _)) => Some(wake),
                futures_util::future::Either::Right((None, _)) => return,
            }
        };
        if let Some(ReleasePollWake::Updating { from }) = woke {
            updating = true;
            if running_from.is_none() {
                running_from = Some(from.unwrap_or_default());
            }
            if sleep_or_cancel(RELEASE_POLL_UPDATING_MS, &mut stop_rx).await {
                return;
            }
        }
    }
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
pub(crate) async fn wait_for_server_release_update(
    c: &SessionCreds,
    poll_interval: Duration,
    timeout: Duration,
) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return;
        }
        tokio::time::sleep(poll_interval.min(deadline - now)).await;
        match c.get_json_status::<ServerReleaseState>("/api/release").await {
            Ok(rel) if !rel.updating => return,
            Err((401 | 404, _)) => return,
            Ok(_) | Err(_) => {
                // Still updating, or portal is restarting mid-swap.
            }
        }
    }
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
async fn run_app_update_check(
    manual: bool,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    busy: std::sync::Arc<std::sync::atomic::AtomicBool>,
    installing: std::sync::Arc<std::sync::atomic::AtomicBool>,
    staged: std::sync::Arc<tokio::sync::Mutex<Option<(String, PathBuf)>>>,
) {
    use std::sync::atomic::Ordering;
    if installing.load(Ordering::Acquire) || busy.swap(true, Ordering::AcqRel) {
        return;
    }
    if manual {
        emit(BackendEvent::AppUpdate(AppUpdateState::Checking));
    }
    let already = staged.lock().await.clone();
    let emit_dl = emit.clone();
    let installing_dl = installing.clone();
    let result = updater::check_and_stage(
        already.as_ref().map(|(v, p)| (v.as_str(), p.as_path())),
        move |version| {
            if !installing_dl.load(Ordering::Acquire) {
                emit_dl(BackendEvent::AppUpdate(AppUpdateState::Downloading {
                    version,
                }));
            }
        },
    )
    .await;

    if installing.load(Ordering::Acquire) {
        busy.store(false, Ordering::Release);
        return;
    }

    match result {
        Ok(updater::CheckOutcome::Ready {
            version,
            notes,
            staged_path,
        }) => {
            *staged.lock().await = Some((version.clone(), staged_path.clone()));
            emit(BackendEvent::AppUpdate(AppUpdateState::Ready {
                version,
                notes,
                staged_path: staged_path.to_string_lossy().into_owned(),
            }));
        }
        Ok(updater::CheckOutcome::UpToDate) => {
            if manual {
                emit(BackendEvent::AppUpdate(AppUpdateState::UpToDate));
                let emit_reset = emit.clone();
                let busy_reset = busy.clone();
                spawn_task(async move {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    if !busy_reset.load(Ordering::Acquire) {
                        emit_reset(BackendEvent::AppUpdate(AppUpdateState::Idle));
                    }
                });
            }
        }
        Err(msg) => {
            if manual {
                emit(BackendEvent::AppUpdate(AppUpdateState::Error(msg)));
            }
        }
    }
    busy.store(false, Ordering::Release);
}

fn spawn_default_model_load(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    force_refresh: bool,
) {
    spawn_task(async move {
        let _guard = c.default_model_lock.lock().await;
        let result = if force_refresh {
            c.post_json("/api/model/refresh", json!({})).await
        } else {
            c.get_json("/api/model").await
        };
        match result {
            Ok(choice) => emit(BackendEvent::DefaultModelLoaded(choice)),
            Err(e) if force_refresh => emit(BackendEvent::Error(e)),
            Err(_) => {}
        }
    });
}

fn spawn_initial_loads(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    dict_tx: mpsc::UnboundedSender<DictationWorkerMsg>,
) {
    let c1 = c.clone();
    let e1 = emit.clone();
    spawn_task(async move {
        match c1.get_json::<Vec<SessionRow>>("/api/sessions").await {
            Ok(rows) => e1(BackendEvent::SessionsLoaded(rows)),
            Err(e) if e == "401" => e1(BackendEvent::SignedOut),
            Err(e) => e1(BackendEvent::Error(e)),
        }
        if let Ok(rows) = c1
            .get_json::<Vec<SnoozedSession>>("/api/sessions?snoozed=only")
            .await
        {
            e1(BackendEvent::SnoozedSessionsLoaded(rows));
        }
    });

    let c2 = c.clone();
    let e2 = emit.clone();
    spawn_task(async move {
        if let Ok(cmds) = c2.get_json::<Vec<CommandItem>>("/api/commands").await {
            e2(BackendEvent::CommandsLoaded(cmds));
        }
    });

    spawn_default_model_load(c.clone(), emit.clone(), false);

    let c4 = c.clone();
    let e4 = emit.clone();
    spawn_task(async move {
        if let Ok(picks) = c4.get_json::<ModelPicks>("/api/model-picks").await {
            e4(BackendEvent::ModelPicksLoaded(picks));
        }
    });

    let c5 = c.clone();
    let e5 = emit.clone();
    spawn_task(async move {
        if let Ok(groups) = c5.get_json::<Vec<ChatGroup>>("/api/groups").await {
            e5(BackendEvent::GroupsLoaded(groups));
        }
    });

    spawn_task(async move {
        match c.get_json_status::<DictationState>("/api/dictation").await {
            Ok(st) => {
                let preparing = st.is_preparing();
                emit(BackendEvent::DictationLoaded(Some(st)));
                let _ = dict_tx.send(DictationWorkerMsg::StateFetched {
                    preparing,
                    include_models: false,
                });
            }
            Err(_) => emit(BackendEvent::DictationLoaded(None)),
        }
    });
}

#[cfg(not(target_arch = "wasm32"))]
async fn sleep_or_cancel(ms: u64, cancel_rx: &mut tokio::sync::oneshot::Receiver<()>) -> bool {
    let sleep = std::pin::pin!(tokio::time::sleep(Duration::from_millis(ms)));
    matches!(
        futures_util::future::select(sleep, cancel_rx).await,
        futures_util::future::Either::Right(_)
    )
}

#[cfg(not(target_arch = "wasm32"))]
async fn run_ws_loop(
    creds: std::sync::Arc<SessionCreds>,
    mut out_rx: mpsc::UnboundedReceiver<String>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    let mut backoff_ms: u64 = 1000;
    let mut last_watch: Option<String> = None;

    loop {
        while let Ok(msg) = out_rx.try_recv() {
            last_watch = Some(msg);
        }

        let ws_url = if let Some(rest) = creds.origin.strip_prefix("https://") {
            format!("wss://{rest}/ws")
        } else if let Some(rest) = creds.origin.strip_prefix("http://") {
            format!("ws://{rest}/ws")
        } else {
            format!("wss://{}/ws", creds.origin)
        };

        let mut req = match ws_url.into_client_request() {
            Ok(r) => r,
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                continue;
            }
        };
        if let Ok(val) = HeaderValue::from_str(&creds.origin) {
            req.headers_mut().insert("Origin", val);
        }
        req.headers_mut()
            .insert("User-Agent", HeaderValue::from_static(UA));
        if let Some(ref c) = creds.cookie
            && let Ok(val) = HeaderValue::from_str(c)
        {
            req.headers_mut().insert("Cookie", val);
        }

        match tokio_tungstenite::connect_async(req).await {
            Ok((ws_stream, _)) => {
                backoff_ms = 1000;
                emit(BackendEvent::WsLinked(true));
                let (mut sink, mut stream) = ws_stream.split();
                if let Some(ref msg) = last_watch {
                    let _ = sink.send(WsMessage::Text(msg.clone().into())).await;
                }

                let mut revoked = false;
                loop {
                    tokio::select! {
                        Some(msg) = out_rx.recv() => {
                            last_watch = Some(msg.clone());
                            if sink.send(WsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                        frame = stream.next() => {
                            match frame {
                                Some(Ok(WsMessage::Text(text))) => {
                                    handle_ws_frame(&text, &emit);
                                }
                                Some(Ok(WsMessage::Close(close))) => {
                                    if close.as_ref().is_some_and(|c| u16::from(c.code) == 1008) {
                                        revoked = true;
                                    }
                                    break;
                                }
                                Some(Ok(WsMessage::Ping(p))) => {
                                    let _ = sink.send(WsMessage::Pong(p)).await;
                                }
                                Some(Ok(_)) => {}
                                Some(Err(_)) | None => break,
                            }
                        }
                    }
                }
                emit(BackendEvent::WsLinked(false));
                if revoked {
                    emit(BackendEvent::SignedOut);
                    return;
                }
            }
            Err(_) => {
                emit(BackendEvent::WsLinked(false));
            }
        }

        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
        backoff_ms = (backoff_ms * 2).min(15_000);
    }
}

#[cfg(target_arch = "wasm32")]
async fn sleep_or_cancel(ms: u64, cancel_rx: &mut tokio::sync::oneshot::Receiver<()>) -> bool {
    use futures_util::future::{Either, select};
    use wasm_bindgen::JsCast;
    use wasm_bindgen::closure::Closure;

    struct TimerGuard {
        id: Option<i32>,
        _cb: Closure<dyn FnMut()>,
    }
    impl Drop for TimerGuard {
        fn drop(&mut self) {
            if let Some(id) = self.id
                && let Some(win) = web_sys::window()
            {
                win.clear_timeout_with_handle(id);
            }
        }
    }

    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let mut tx = Some(tx);
    let cb = Closure::<dyn FnMut()>::new(move || {
        if let Some(tx) = tx.take() {
            let _ = tx.send(());
        }
    });
    let id = web_sys::window().and_then(|win| {
        win.set_timeout_with_callback_and_timeout_and_arguments_0(
            cb.as_ref().unchecked_ref(),
            ms.min(i32::MAX as u64) as i32,
        )
        .ok()
    });
    let _guard = TimerGuard { id, _cb: cb };
    matches!(select(rx, cancel_rx).await, Either::Right(_))
}

#[cfg(target_arch = "wasm32")]
async fn run_ws_loop(
    creds: std::sync::Arc<SessionCreds>,
    mut out_rx: mpsc::UnboundedReceiver<String>,
    mut cancel_rx: tokio::sync::oneshot::Receiver<()>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    use futures_util::future::{Either, select};
    use std::pin::pin;
    use wasm_bindgen::JsCast;
    use wasm_bindgen::closure::Closure;

    enum WsEv {
        Open,
        Text(String),
        Closed(u16),
        Error,
    }

    let mut backoff_ms: u64 = 1000;
    let mut last_watch: Option<String> = None;

    loop {
        if !matches!(
            cancel_rx.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ) {
            return;
        }
        while let Ok(msg) = out_rx.try_recv() {
            last_watch = Some(msg);
        }

        let ws_url = if let Some(rest) = creds.origin.strip_prefix("https://") {
            format!("wss://{rest}/ws")
        } else if let Some(rest) = creds.origin.strip_prefix("http://") {
            format!("ws://{rest}/ws")
        } else {
            format!("wss://{}/ws", creds.origin)
        };

        let Ok(ws) = web_sys::WebSocket::new(&ws_url) else {
            emit(BackendEvent::WsLinked(false));
            if sleep_or_cancel(backoff_ms, &mut cancel_rx).await {
                return;
            }
            backoff_ms = (backoff_ms * 2).min(15_000);
            continue;
        };

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<WsEv>();

        let open_tx = ev_tx.clone();
        let onopen = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| {
            let _ = open_tx.send(WsEv::Open);
        });
        ws.set_onopen(Some(onopen.as_ref().unchecked_ref()));

        let msg_tx = ev_tx.clone();
        let onmessage = Closure::<dyn FnMut(web_sys::MessageEvent)>::new(
            move |ev: web_sys::MessageEvent| {
                if let Some(text) = ev.data().as_string() {
                    let _ = msg_tx.send(WsEv::Text(text));
                }
            },
        );
        ws.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));

        let close_tx = ev_tx.clone();
        let onclose =
            Closure::<dyn FnMut(web_sys::CloseEvent)>::new(move |ev: web_sys::CloseEvent| {
                let _ = close_tx.send(WsEv::Closed(ev.code()));
            });
        ws.set_onclose(Some(onclose.as_ref().unchecked_ref()));

        let err_tx = ev_tx;
        let onerror = Closure::<dyn FnMut(web_sys::ErrorEvent)>::new(move |_| {
            let _ = err_tx.send(WsEv::Error);
        });
        ws.set_onerror(Some(onerror.as_ref().unchecked_ref()));

        let mut connected = false;
        let mut revoked = false;
        let mut cancelled = false;

        loop {
            let next_ev = pin!(ev_rx.recv());
            let next_out = pin!(out_rx.recv());
            let io_fut = select(next_ev, next_out);
            match select(io_fut, &mut cancel_rx).await {
                Either::Right(_) => {
                    cancelled = true;
                    break;
                }
                Either::Left((Either::Left((ev, _)), _)) => match ev {
                    Some(WsEv::Open) => {
                        connected = true;
                        backoff_ms = 1000;
                        emit(BackendEvent::WsLinked(true));
                        if let Some(ref msg) = last_watch {
                            let _ = ws.send_with_str(msg);
                        }
                    }
                    Some(WsEv::Text(text)) => {
                        handle_ws_frame(&text, &emit);
                    }
                    Some(WsEv::Closed(code)) => {
                        if code == 1008 {
                            revoked = true;
                        }
                        break;
                    }
                    Some(WsEv::Error) | None => break,
                },
                Either::Left((Either::Right((msg, _)), _)) => match msg {
                    Some(msg) => {
                        last_watch = Some(msg.clone());
                        if connected && ws.send_with_str(&msg).is_err() {
                            break;
                        }
                    }
                    None => {
                        cancelled = true;
                        break;
                    }
                },
            }
        }

        ws.set_onopen(None);
        ws.set_onmessage(None);
        ws.set_onclose(None);
        ws.set_onerror(None);
        let _ = ws.close();
        drop((onopen, onmessage, onclose, onerror));

        emit(BackendEvent::WsLinked(false));
        if revoked {
            emit(BackendEvent::SignedOut);
            return;
        }
        if cancelled || sleep_or_cancel(backoff_ms, &mut cancel_rx).await {
            return;
        }
        backoff_ms = (backoff_ms * 2).min(15_000);
    }
}

fn handle_ws_frame(raw: &str, emit: &std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>) {
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let kind = v.get("kind").and_then(|k| k.as_str()).unwrap_or("");
    match kind {
        "hub.connected" => {
            let build = v
                .get("hermes")
                .and_then(|h| serde_json::from_value::<AgentBuild>(h.clone()).ok());
            emit(BackendEvent::HubConnected(build));
        }
        "hub.disconnected" => emit(BackendEvent::HubDisconnected),
        "agent.build" => {
            if let Some(build) = v
                .get("hermes")
                .and_then(|h| serde_json::from_value::<AgentBuild>(h.clone()).ok())
            {
                emit(BackendEvent::AgentBuild(build));
            }
        }
        "sessions.changed" => {
            emit(BackendEvent::StatusChanged {
                session: String::new(),
                status: None,
                unread: false,
            });
        }
        "profile.changed" => emit(BackendEvent::RemoteInvalidated("profile")),
        "secrets.changed" => emit(BackendEvent::RemoteInvalidated("secrets")),
        "providers.changed" => emit(BackendEvent::RemoteInvalidated("providers")),
        "mcp.changed" => emit(BackendEvent::RemoteInvalidated("mcp")),
        "prs.changed" => emit(BackendEvent::RemoteInvalidated("prs")),
        "status" => {
            let session = v
                .get("session")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            let status = v.get("status").and_then(|s| s.as_str()).map(str::to_owned);
            let unread = v.get("unread").and_then(|b| b.as_bool()).unwrap_or(false);
            if !session.is_empty() {
                emit(BackendEvent::StatusChanged {
                    session,
                    status,
                    unread,
                });
            }
        }
        "request" => {
            let session = v
                .get("session")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            if let Some(req) = v
                .get("request")
                .and_then(|r| serde_json::from_value::<PortalRequest>(r.clone()).ok())
            {
                emit(BackendEvent::RequestAdded {
                    session,
                    request: req,
                });
            }
        }
        "request.closed" => {
            let session = v
                .get("session")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            let id = v
                .get("id")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            emit(BackendEvent::RequestClosed { session, id });
        }
        "alert" => {
            let session = v.get("session").and_then(|s| s.as_str()).map(str::to_owned);
            let title = v
                .get("title")
                .and_then(|s| s.as_str())
                .unwrap_or("Nako")
                .to_owned();
            let body = v
                .get("body")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            emit(BackendEvent::Alert {
                session,
                title,
                body,
            });
        }
        "session.moved" => {
            let from = v
                .get("from")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            let to = v
                .get("to")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            if !from.is_empty() && !to.is_empty() {
                emit(BackendEvent::SessionMoved { from, to });
            }
        }
        "event" => {
            let session = v
                .get("session")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            let ev_type = v.get("type").and_then(|s| s.as_str()).unwrap_or("");
            let p = v.get("payload").cloned().unwrap_or(Value::Null);
            match ev_type {
                "message.start" => emit(BackendEvent::TurnStarted { session }),
                "gateway.message" => {
                    let message = LiveMessage {
                        id: p
                            .get("id")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_owned(),
                        text: p
                            .get("text")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_owned(),
                        after: None,
                    };
                    emit(BackendEvent::LiveMessageUpdate { session, message });
                }
                "tool" => {
                    let state = match p.get("state").and_then(|s| s.as_str()).unwrap_or("done") {
                        "running" => "running",
                        "failed" => "failed",
                        _ => "done",
                    };
                    let tool = LiveTool {
                        id: p
                            .get("id")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_owned(),
                        name: p
                            .get("name")
                            .and_then(|s| s.as_str())
                            .unwrap_or("tool")
                            .to_owned(),
                        context: p
                            .get("context")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_owned(),
                        state: state.to_owned(),
                    };
                    emit(BackendEvent::LiveToolUpdate { session, tool });
                }
                "message.queued" => {
                    if let Ok(item) = serde_json::from_value::<QueuedMessage>(p)
                        && !item.id.is_empty()
                    {
                        emit(BackendEvent::MessageQueued { session, item });
                    }
                }
                "message.steered" => {
                    let id = p
                        .get("id")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_owned();
                    let row_id = p.get("row_id").filter(|r| !r.is_null()).cloned();
                    emit(BackendEvent::MessageSteered {
                        session,
                        id,
                        row_id,
                    });
                }
                "turn.synced" => {
                    let live = p
                        .get("live")
                        .and_then(|l| serde_json::from_value::<Live>(l.clone()).ok());
                    let queued = p
                        .get("queued")
                        .and_then(|q| serde_json::from_value::<Vec<QueuedMessage>>(q.clone()).ok())
                        .unwrap_or_default();
                    emit(BackendEvent::TurnSynced {
                        session,
                        live,
                        queued,
                    });
                }
                "message.complete" => emit(BackendEvent::TurnCompleted { session }),
                "session.title" => {
                    if let Some(title) = p.get("title").and_then(|s| s.as_str()) {
                        emit(BackendEvent::SessionTitleChanged {
                            session,
                            title: title.to_owned(),
                        });
                    }
                }
                "error" => {
                    let msg = p
                        .get("message")
                        .and_then(|s| s.as_str())
                        .unwrap_or("Something went wrong")
                        .to_owned();
                    emit(BackendEvent::Error(msg));
                }
                _ => {}
            }
        }
        _ => {}
    }
}

async fn fetch_session_page(
    c: &SessionCreds,
    id: &str,
    since: Option<i64>,
) -> Result<OpenSession, String> {
    let path = match since {
        Some(from) => format!("/api/sessions/{}?paging=row&since={from}", encode_seg(id)),
        None => format!("/api/sessions/{}?paging=row", encode_seg(id)),
    };
    let mut session = c.get_json::<OpenSession>(&path).await?;
    let mut from_cursor = since.unwrap_or(0);
    let mut next = session.next.filter(|&n| n > from_cursor);
    while let Some(from) = next {
        from_cursor = from;
        let p = format!("/api/sessions/{}?paging=row&since={from}", encode_seg(id));
        match c.get_json::<OpenSession>(&p).await {
            Ok(page) => {
                session.messages.extend(page.messages);
                session.chat_titles.extend(page.chat_titles);
                session.title = page.title;
                session.running = page.running;
                session.status = page.status;
                session.requests = page.requests;
                session.live = page.live;
                session.queued = page.queued;
                session.prs = page.prs;
                session.moved_to = page.moved_to;
                if page.refresh_from.is_some() {
                    session.refresh_from = page.refresh_from;
                }
                next = page.next.filter(|&n| n > from_cursor);
            }
            Err(_) => break,
        }
    }
    if session.refresh_from.is_none() {
        session.refresh_from = crate::model::last_row_id(&session.messages).or(since);
    }
    Ok(session)
}

pub fn encode_seg(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

/// Key for the local preview of a sent image, used until its saved message loads.
pub fn sent_image_url(client_id: &str, index: usize, name: &str) -> String {
    format!("blob:{client_id}-{index}/{name}")
}

pub fn file_api_url(session: &str, path: &str, row_id: Option<i64>) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    ser.append_pair("session", session);
    ser.append_pair("path", path);
    if let Some(row) = row_id {
        ser.append_pair("row", &row.to_string());
    }
    format!("/api/file?{}", ser.finish())
}
