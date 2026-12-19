use crate::backend::{
    BackendBridge, BackendCmd, BackendEvent, DesktopAction, MessageDelivery, Setting, UploadFile, sent_image_url,
};
use crate::contracts::{
    self, AccountSigninPrompt, AccountSigninState, ApprovalParams, ChatStatus, CustomProviderInput, GroupStatus,
    ProviderKind, RequestAnswer, ToolState, UpdateGroup,
};
use crate::config::{AppConfig, DEFAULT_ORIGIN, ThemePref, normalize_origin};
use crate::dictation::append_transcript;
use crate::icons::ANTIGRAVITY_SVG;
use crate::model::{
    AgentBuild, AgentErrorRow, CacheRate, MachineLoad, AppUpdateState, ArchivedSession, BackgroundProcess, ChatGroup,
    CommandItem, CommandNote, DesktopInfo, DesktopState, DictationModel, DictationState, DictationStatus, DictationUpdate,
    DocContentResponse, DocSearchHit, DocsListResponse, EnvironmentsData, GatewayLogRow,
    GroupArchiveIdleResult, GroupCounts, GroupOverviewData, GroupThread, HistoryMessage, Live,
    LiveMessage, LiveTool, McpCatalogEntry, McpList, McpTestResult, Me, ModelChoice, ModelPicks,
    ModelPreset, ModelPresetPick, ModelProvider, ModelSelection, ModuleField, ModuleFieldKind, ModuleInfo, ModuleValue, OpenSession, OutboxDelivery,
    OutboxItem, Passkey, PortalRequest, ProviderAccount, ProviderInfo,
    QueuedMessage, ReleaseCheckStatus, RunningServerUpdate, SearchHit, SecretInfo,
    ServerReleaseState, SessionRow, SnoozedSession, TurnStep, TurnTimeline, TurnTimingRow,
    UsageAccount, UsageCredits, UsageData, UsageProvider, UsageResetOption, UsageResets, UsageWindow,
    VoiceProviderInfo, VoiceSettings, default_snooze_inputs, is_image_path, latest_mini_messages,
    parse_custom_snooze, promote_steered_message, prune_outbox, upsert_queued,
};
use crate::ui::lightbox::{LIGHTBOX_KEY, LightboxState};
use rune::{
    ClipboardContent, FileDialogOptions, FileHandle, Image, ImageCache, PointerPress, TextEdit, Tx,
};
use rune_kit::{ComboboxState, KitTheme};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

pub const NAKO_AVATAR_PNG: &[u8] = include_bytes!("../assets/nako.png");

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Screen {
    Connect,
    SignIn,
    Main,
    /// Web: approve a desktop app's sign-in (`#/desktop?...`).
    ApproveDesktop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsPage {
    General,
    Notifications,
    Account,
    Connections,
    Users,
    Models,
    Errors,
    Performance,
    Usage,
    Logs,
    Providers,
    Secrets,
    Mcp,
    Modules,
    Environments,
}

impl SettingsPage {
    pub fn label(self) -> &'static str {
        match self {
            Self::General => "General",
            Self::Notifications => "Notifications",
            Self::Account => "Account",
            Self::Connections => "Connected accounts",
            Self::Users => "Users",
            Self::Models => "Models",
            Self::Errors => "Errors",
            Self::Performance => "Performance",
            Self::Usage => "Usage",
            Self::Logs => "Logs",
            Self::Providers => "Providers",
            Self::Secrets => "Secrets",
            Self::Mcp => "MCP servers",
            Self::Modules => "Modules",
            Self::Environments => "Environments",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ActiveRoute {
    NewChat,
    Chat(String),
    Settings(SettingsPage),
    Desktops,
    Requests,
    Docs,
}

/// Thumbnail edge for image attachments waiting in the composer, in points.
pub const ATTACHMENT_THUMB_PT: f32 = 120.0;

#[derive(Clone, Debug)]
pub struct PendingAttachment {
    pub key: String,
    pub path: PathBuf,
    pub name: String,
    pub handle: Option<FileHandle>,
    pub bytes: Option<Vec<u8>>,
    pub preview: Option<Image>,
    /// First lines of a text attachment, shown in its composer tile.
    pub snippet: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ModelConfirmState {
    pub session_id: String,
    pub pick: ModelSelection,
    pub confirmation: String,
    pub message: String,
}

/// Which list a search row sits under.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchSection {
    Chats,
    Snoozed,
    Archived,
    Messages,
}

/// One row of the chat search: a chat whose title matches, or one a message matched in.
#[derive(Clone, Debug)]
pub struct SearchRow {
    pub section: SearchSection,
    pub id: String,
    pub title: String,
    pub snippet: Option<String>,
    pub archived: bool,
    pub snoozed_until: Option<f64>,
    pub notifications: bool,
    pub at: f64,
}

/// Most rows one search section draws.
const SEARCH_SECTION_ROWS: usize = 50;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LightboxItem {
    pub url: String,
    pub name: String,
}

#[derive(Clone, Debug)]
pub enum AccountSignin {
    Starting(u64),
    Paste { attempt: String, url: String, opened: bool },
    Device {
        attempt: String,
        url: String,
        code: String,
        interval: f64,
        poll_at: Option<f64>,
    },
    Finishing(String),
    Failed(String),
}

impl AccountSignin {
    fn attempt(&self) -> Option<&str> {
        match self {
            Self::Paste { attempt, .. } | Self::Device { attempt, .. } | Self::Finishing(attempt) => Some(attempt),
            Self::Starting(_) | Self::Failed(_) => None,
        }
    }

    fn schedule_poll(&mut self, tx: &mut Tx) {
        if let Self::Device { interval, poll_at, .. } = self {
            let due = tx.clock() + *interval;
            *poll_at = Some(due);
            tx.wake_at(due);
        }
    }
}

#[derive(Clone, Debug, Default)]
pub enum ActiveModal {
    #[default]
    None,
    Search,
    Access(crate::access::AccessDialog),
    RenameChat {
        session_id: String,
    },
    SnoozeChat {
        session_id: String,
    },
    GroupPicker {
        session_id: String,
    },
    RenameGroup {
        group_id: String,
    },
    ModelConfirm(ModelConfirmState),
    Machine(crate::machines::MachineDialog),
    CreateDesktop,
    ConfirmPurgeDesktop {
        name: String,
    },
    ManagePresets,
    EditPreset(ModelPreset),
    ProviderDetail {
        slug: String,
        replacing: bool,
    },
    AccountSignin { slug: String, step: AccountSignin },
    Confirmed {
        key: &'static str,
        width: f32,
        title: String,
        message: &'static str,
        until: f64,
        back_to_presets: bool,
    },
    AddProvider,
    /// Add (no slug) or edit an OpenAI-compatible provider.
    CustomProvider {
        slug: Option<String>,
    },
    SecretDetail {
        name: String,
        replacing: bool,
    },
    NewSecret {
        module_field: Option<(String, String)>,
    },
    ModuleSettings {
        name: String,
    },
    ModuleSetup {
        name: String,
        label: String,
        prompt: String,
        copied: bool,
    },
    ProcessLog {
        pid: String,
        output: String,
    },
    ChatFiles,
    Video,
    DesktopViewer,
    Attachment(Box<crate::ui::attachment_preview::Preview>),
    Lightbox {
        items: Vec<LightboxItem>,
        index: usize,
    },
    UpdateReady,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum ActivePopover {
    #[default]
    None,
    ChatContext {
        session_id: String,
        point: PointerPress,
    },
    SnoozedActions(String),
    DesktopActions(String),
    GroupContext {
        group_id: String,
        point: PointerPress,
    },
    ModelPicker,
    ChatActions,
    Processes,
    DefaultModelPicker,
    SlackJudgePicker,
    ErpOptions,
    DictationModelPicker,
    VoicePicker,
    VoiceSpeedPicker,
    VersionDetails,
    LoadAlerts,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DictationPhase {
    #[default]
    Idle,
    Starting,
    Recording,
    Transcribing,
}

#[derive(Clone, Debug, Default)]
pub struct DictationUiState {
    pub server: Option<DictationState>,
    pub models: Vec<DictationModel>,
    pub phase: DictationPhase,
    pending: Option<PendingDictation>,
    pub elapsed_secs: u32,
    pub level: f32,
    pub level_falling: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ComposerTarget {
    Chat(String),
    Request(String),
}

#[derive(Clone, Debug)]
struct PendingDictation {
    target: ComposerTarget,
    send: Option<(String, Vec<String>, Option<ModelSelection>)>,
}

/// A module's settings as they're being edited.
#[derive(Default)]
pub struct ModuleForm {
    pub fields: Vec<ModuleField>,
    /// The saved values, with the switches, lists and picks changed since.
    pub values: HashMap<String, Option<ModuleValue>>,
    /// What's typed in each text box; for a list, the entry not added yet.
    pub edits: HashMap<String, TextEdit>,
    pub pickers: HashMap<String, ComboboxState>,
    pub account_lookup: Option<(u64, String)>,
    /// Opened because the module can't be turned on yet, so saving turns it on too.
    pub turn_on: bool,
    pub saving: bool,
    pub error: Option<String>,
}

impl ModuleForm {
    pub fn new(module: &ModuleInfo, turn_on: bool) -> Self {
        let mut edits = HashMap::new();
        for field in &module.fields {
            if field.destinations.is_some() || field.accounts.is_some() {
                continue;
            }
            let typed = match (field.kind, module.settings.get(&field.key)) {
                (ModuleFieldKind::Text | ModuleFieldKind::Longtext, Some(Some(ModuleValue::Text(v)))) => v.clone(),
                (ModuleFieldKind::Number, Some(Some(ModuleValue::Number(v)))) => v.to_string(),
                _ => continue,
            };
            edits.insert(field.key.clone(), TextEdit::new(typed));
        }
        Self {
            fields: module.fields.clone(),
            values: module.settings.clone(),
            edits,
            turn_on,
            ..Default::default()
        }
    }

    pub fn list(&self, key: &str) -> Vec<String> {
        match self.values.get(key) {
            Some(Some(ModuleValue::List(items))) => items.clone(),
            _ => Vec::new(),
        }
    }

    /// Adds what's typed in a list's box to the list.
    pub fn add_typed(&mut self, key: &str) {
        let Some(edit) = self.edits.get_mut(key) else {
            return;
        };
        let typed = edit.text.clone();
        edit.clear();
        let mut items = self.list(key);
        for item in typed.split(|c: char| c == ',' || c.is_whitespace()) {
            if !item.is_empty() && !items.iter().any(|x| x == item) {
                items.push(item.to_owned());
            }
        }
        self.values.insert(key.to_owned(), Some(ModuleValue::List(items)));
    }

    /// Every setting that has a value, as the server saves them.
    pub fn settings(&mut self) -> HashMap<String, ModuleValue> {
        for field in self.fields.clone() {
            let typed = self.edits.get(&field.key).map(|e| e.text.clone());
            match (field.kind, typed) {
                (ModuleFieldKind::List, _) => self.add_typed(&field.key),
                (ModuleFieldKind::Text | ModuleFieldKind::Longtext, Some(typed)) => {
                    self.values.insert(field.key, Some(ModuleValue::Text(typed)));
                }
                (ModuleFieldKind::Number, Some(typed)) => {
                    let number = serde_json::from_str::<f64>(typed.trim());
                    self.values.insert(field.key, number.ok().map(ModuleValue::Number));
                }
                _ => {}
            }
        }
        let set = self.values.iter().filter_map(|(k, v)| Some((k.clone(), v.clone()?)));
        set.collect()
    }
}

pub enum Feedback {
    Pending,
    Done(f64),
    Error(String),
}

#[derive(Default)]
pub struct SettingsState {
    pub feedback: HashMap<Setting, Feedback>,
    pub page_error: Option<String>,
    pub form_error: Option<String>,
    pub saving: bool,
    form: u64,
    // General
    pub name_input: TextEdit,
    pub editing_server: bool,
    pub server_input: TextEdit,
    pub build_copy: rune_kit::CopyButtonState,
    // Account
    pub passkeys: Vec<Passkey>,
    pub passkeys_loaded: bool,
    // Nako / Models
    pub slack_judge: Option<ModelChoice>,
    pub voice: Option<VoiceSettings>,
    /// The preset whose trash was pressed and now shows Delete / Cancel.
    pub preset_delete_confirm: Option<String>,
    /// The preset editor was opened from Manage presets and goes back there when it closes.
    pub preset_editor_from_manage: bool,
    pub default_model_filter: TextEdit,
    pub dictation_model_filter: TextEdit,
    // Preset editor inputs
    pub preset_name_input: TextEdit,
    pub preset_icon_input: TextEdit,
    pub preset_model_filter: TextEdit,
    pub preset_effort: ComboboxState,
    pub preset_speed: ComboboxState,
    pub preset_instructions_input: TextEdit,
    // Errors
    pub errors: Vec<AgentErrorRow>,
    pub errors_before: Option<i64>,
    pub errors_shell: bool,
    pub errors_loading: bool,
    // Performance
    pub timings: Vec<TurnTimingRow>,
    pub timings_before: Option<f64>,
    pub timings_loading: bool,
    pub timings_all: bool,
    pub timeline: Option<TurnTimeline>,
    // Usage
    pub usage: Option<UsageData>,
    pub usage_error: Option<String>,
    pub usage_resetting: Option<Setting>,
    usage_generation: u64,
    // Gateway Logs
    pub log_rows: Vec<GatewayLogRow>,
    pub log_before: Option<f64>,
    pub log_loading: bool,
    pub log_platform: String,
    pub log_picker: ComboboxState,
    pub log_sources: Vec<contracts::GatewayLogSource>,
    log_generation: u64,
    pub log_kind: String,
    pub log_text: TextEdit,
    pub log_to_nako: bool,
    pub log_selected_key: Option<String>,
    // Providers
    pub providers: Option<Vec<ProviderInfo>>,
    pub providers_unavailable: bool,
    signin_form: u64,
    pub signin_code: TextEdit,
    pub provider_key_input: TextEdit,
    pub provider_key_revealed: bool,
    pub add_provider_filter: TextEdit,
    pub custom_name: TextEdit,
    pub custom_url: TextEdit,
    pub custom_key: TextEdit,
    pub custom_key_revealed: bool,
    pub custom_key_cleared: bool,
    pub custom_models: Vec<TextEdit>,
    /// Raw base64 PNG, or empty for no icon.
    pub custom_icon: String,
    pub custom_icon_image: Option<Image>,
    pub custom_error: Option<String>,
    pub custom_saving: bool,
    pub custom_icon_loading: bool,
    custom_form: u64,
    // Secrets
    pub secrets: Option<Vec<SecretInfo>>,
    pub secrets_unavailable: bool,
    pub secrets_filter: TextEdit,
    pub secret_replace_input: TextEdit,
    pub secret_replace_revealed: bool,
    pub new_secret_name: TextEdit,
    pub new_secret_note: TextEdit,
    pub new_secret_value: TextEdit,
    pub new_secret_revealed: bool,
    // Modules
    pub modules: Option<Vec<ModuleInfo>>,
    pub modules_unavailable: bool,
    pub module_form: ModuleForm,
    account_request: u64,
    // MCP
    pub mcp: Option<McpList>,
    pub mcp_unavailable: bool,
    pub mcp_tab: usize, // 0 = Installed, 1 = Catalog, 2 = Add custom
    pub mcp_catalog: Vec<McpCatalogEntry>,
    pub mcp_catalog_filter: TextEdit,
    pub mcp_tests: HashMap<String, McpTestResult>,
    pub mcp_testing: HashSet<String>,
    pub mcp_custom_name: TextEdit,
    pub mcp_custom_url: TextEdit,
    pub mcp_custom_cmd: TextEdit,
    pub mcp_custom_token: TextEdit,
    // Environments
    pub environments: Option<EnvironmentsData>,
    pub environments_loaded: bool,
    pub environment_filter: TextEdit,
    pub expanded_environment: Option<String>,
    pub show_stopped: bool,
}

#[derive(Default)]
pub struct DesktopsState {
    pub viewer: Option<crate::ui::desktop_viewer::Viewer>,
    pub position: Option<[f32; 2]>,
    pub chat_bottom: f32,
    pub session: Option<String>,
    pub active: Option<String>,
    pub minimized: bool,
    decoding: Option<Image>,
    pub rows: Vec<DesktopInfo>,
    pub previews: HashMap<String, Image>,
    pub loaded: bool,
    pub busy: HashSet<String>,
    pub new_desktop_name: TextEdit,
    pub new_desktop_error: Option<String>,
    pub load_error: Option<String>,
    pub error: Option<String>,
    generation: u64,
    loading: bool,
    refresh_at: f64,
}

#[derive(Default)]
struct ComposerDraft {
    text: String,
    attachments: Vec<PendingAttachment>,
    model: Option<ModelSelection>,
}

#[derive(Default)]
pub struct RequestsState {
    pub history_open: bool,
    pub history_details: HashSet<String>,
    pub pending: i64,
    pub items: Option<Vec<contracts::OwnerRequest>>,
    pub full_asks: HashSet<String>,
    pub responding: Option<String>,
    drafts: HashMap<String, ComposerDraft>,
    chat: ComposerDraft,
    pub sending: bool,
    pub error: Option<String>,
    pub expanded: Option<String>,
    pub lines: Option<Vec<String>>,
    seq: u64,
    conversation_seq: u64,
}

pub struct DocsState {
    pub list: Option<DocsListResponse>,
    pub loading_list: bool,
    pub search_input: TextEdit,
    pub search_hits: Vec<DocSearchHit>,
    pub searching: bool,
    pub folded_folders: HashSet<String>,
    pub active_doc_id: Option<String>,
    pub content: Option<DocContentResponse>,
    pub loading_doc: bool,
    pub rail_open: bool,
}

impl Default for DocsState {
    fn default() -> Self {
        Self {
            list: None,
            loading_list: false,
            search_input: TextEdit::default(),
            search_hits: Vec::new(),
            searching: false,
            folded_folders: HashSet::new(),
            active_doc_id: None,
            content: None,
            loading_doc: false,
            rail_open: true,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum GroupDockStage {
    #[default]
    Addon,
    List,
    Chat,
}

#[derive(Clone, Debug, Default)]
pub struct GroupDockState {
    pub stage: GroupDockStage,
    pub mini_id: Option<String>,
    pub show_archived: bool,
    pub archive_preview: Option<GroupArchiveIdleResult>,
    pub archive_busy: bool,
}

#[derive(Clone, Debug, Default)]
pub struct MiniThreadCache {
    pub messages: Vec<HistoryMessage>,
    pub refresh_from: Option<i64>,
    pub running: bool,
    pub live: Option<Live>,
    pub loaded: bool,
    pub error: Option<String>,
}

struct SidebarSlide {
    start: f64,
    from: f32,
    progress: f32,
}

pub struct AppState {
    waker: Arc<dyn Fn() + Send + Sync>,
    pub access: crate::access::AccessState,
    pub config: AppConfig,
    pub kit_theme: KitTheme,
    pub screen: Screen,
    pub route: ActiveRoute,
    pub last_chat_route: Option<String>,
    pub backend: Option<Arc<BackendBridge>>,

    // Connection / auth state
    pub origin_input: TextEdit,
    pub me: Option<Me>,
    pub connected: bool,
    pub linked: bool,
    pub connection_settled: bool,
    pub agent: Option<AgentBuild>,
    pub signing_in: bool,
    pub auth_error: Option<String>,
    /// Web: the sign-in address the page opened with (first-passkey setup or desktop approval).
    pub auth_link: Option<crate::links::AuthLink>,
    #[cfg(target_arch = "wasm32")]
    pub service_return: Option<crate::web_auth::ServiceReturn>,
    /// The chat, settings page or docs to open once signed in: the web page's address, or a tapped notification.
    pub start_link: Option<String>,
    /// False while the app is in the background, when its chat isn't being read.
    pub on_screen: bool,
    /// Web: set while opening what the address already names, so it isn't rewritten.
    opening_address: bool,
    pub banner_error: Option<String>,

    // Sidebar state
    pub sidebar_open: bool,
    sidebar_slide: Option<SidebarSlide>,
    pub sidebar_drag_width: Option<f32>,
    pub mobile_drawer_open: bool,
    pub settings_mobile_detail: bool,
    pub sessions: Vec<SessionRow>,
    pub snoozed_sessions: Vec<SnoozedSession>,
    pub archived_sessions: Vec<ArchivedSession>,
    pub sessions_loaded: bool,
    pub groups: Vec<ChatGroup>,
    pub group_overviews: HashMap<String, GroupOverviewData>,
    pub group_overview_sync: HashMap<String, String>,
    pub mini_threads: HashMap<String, MiniThreadCache>,
    pub group_dock: GroupDockState,

    // Open chat state
    pub current: Option<OpenSession>,
    pub session_cache: HashMap<String, OpenSession>,
    pub session_cache_order: Vec<String>,
    pub loading_session: bool,
    pub loading_older: bool,
    pub chat_at_bottom: bool,
    pub live: Live,
    pub sending_now: HashMap<String, String>,
    pub outbox: Vec<OutboxItem>,
    /// Local previews of images sent from this app, by client message id.
    pub sent_images: HashMap<String, Vec<String>>,
    pub command_notes: HashMap<String, Vec<CommandNote>>,
    pub expanded_tools: HashSet<String>,
    pub copied_code: Option<(u64, rune_kit::CopyButtonState)>,
    pub expanded_reasoning: HashSet<String>,
    pub expanded_system: HashSet<String>,
    pub expanded_handoff: HashSet<String>,
    pub clarify_answers: HashMap<String, HashMap<String, TextEdit>>,
    pub revealed_secrets: HashMap<String, String>,
    pub processes: Vec<BackgroundProcess>,

    // In-chat Find (Ctrl/Cmd+F)
    pub chat_find_open: bool,
    pub chat_find_input: TextEdit,
    pub chat_find_idx: usize,

    // Composer state
    #[cfg(target_arch = "wasm32")]
    pub visible_bottom: Option<f32>,
    pub composer: TextEdit,
    pub composer_menu_idx: usize,
    pub drafts: HashMap<String, String>,
    pub attachments: Vec<PendingAttachment>,
    pub drop_hover: bool,
    pub commands: Vec<CommandItem>,
    pub default_model: Option<ModelChoice>,
    /// The server's latest memory and CPU reading, when the install reports it.
    pub machine_load: Option<MachineLoad>,
    /// Providers whose cache hit rate over six hours is under the warning line.
    pub cache_warnings: Vec<CacheRate>,
    pub session_models: HashMap<String, ModelChoice>,
    pub model_picks: ModelPicks,
    pub new_chat_model: Option<ModelSelection>,
    pub model_filter: TextEdit,
    pub secret_dock_input: TextEdit,
    pub secret_dock_revealed: bool,
    pub dictation: DictationUiState,
    pub next_client_id: u64,

    // Explicit modal & popover state machines
    pub chat_files: crate::ui::chat_files::ChatFiles,
    pub modal: ActiveModal,
    pub popover: ActivePopover,
    pub version_trigger_hovered: bool,
    pub version_popover_hovered: bool,
    pub app_update: AppUpdateState,
    pub server_release: Option<ServerReleaseState>,
    pub server_release_check: ReleaseCheckStatus,
    pub server_release_error: Option<String>,
    pub running_server_update: Option<RunningServerUpdate>,

    // Dialog input buffers
    pub search_input: TextEdit,
    pub search_hits: Vec<SearchHit>,
    pub search_loading: bool,
    pub search_sel: usize,
    pub rename_input: TextEdit,
    pub snooze_date_input: TextEdit,
    pub snooze_time_input: TextEdit,
    pub snooze_error: Option<String>,
    pub group_picker_input: TextEdit,
    pub group_rename_input: TextEdit,
    pub lightbox: LightboxState,

    // Settings & Docs
    pub settings: SettingsState,
    pub docs: DocsState,
    pub requests: RequestsState,
    pub machines: crate::machines::Machines,
    pub desktops: DesktopsState,

    // Images (bundled avatar + antigravity SVG + fetched authenticated chat media)
    pub image_cache: ImageCache,
    pub avatar_image: Image,
    pub antigravity_image: Image,
    /// Uploaded icons of custom providers, by provider slug.
    pub provider_icons: HashMap<String, Image>,
    pub fetched_images: HashMap<String, Image>,
    pub fetched_image_bytes: HashMap<String, Arc<[u8]>>,
    pub inflight_images: HashSet<String>,
    pub failed_images: HashSet<String>,
    pub demo_mode: bool,
}

impl AppState {
    pub fn new(waker: Arc<dyn Fn() + Send + Sync>) -> Self {
        let config = AppConfig::load();
        let drafts = crate::config::load_drafts();
        let kit_theme = crate::theme::nako_theme(config.theme);
        let initial_origin = config
            .origin
            .clone()
            .unwrap_or_else(|| DEFAULT_ORIGIN.to_owned());
        let origin_input = TextEdit::new(initial_origin);

        let image_cache = ImageCache::new(waker.clone());
        let avatar_image = image_cache.load(Arc::<[u8]>::from(NAKO_AVATAR_PNG));
        let antigravity_image = image_cache.svg(Arc::<[u8]>::from(ANTIGRAVITY_SVG), 48.0, 2.0);

        #[cfg(target_arch = "wasm32")]
        let service_return = crate::web_auth::take_service_return();
        #[cfg(target_arch = "wasm32")]
        let page_hash = crate::web_auth::page_hash();
        #[cfg(not(target_arch = "wasm32"))]
        let page_hash = String::new();
        let auth_link = crate::links::parse_auth_hash(&page_hash);
        let start_link = (auth_link.is_none() && page_hash.starts_with("#/")).then_some(page_hash);
        let mut auth_error = None;
        if auth_link == Some(crate::links::AuthLink::SignInFailed) {
            auth_error = Some("That sign-in didn't go through. Try again.".to_owned());
        }

        let screen = if matches!(auth_link, Some(crate::links::AuthLink::Setup(_))) {
            Screen::SignIn
        } else if cfg!(target_arch = "wasm32")
            || (config.origin.is_some() && config.cookie.is_some())
        {
            Screen::Main
        } else if config.origin.is_some() {
            Screen::SignIn
        } else {
            Screen::Connect
        };

        Self {
            waker,
            access: Default::default(),
            sidebar_open: config.sidebar_open,
            sidebar_slide: None,
            sidebar_drag_width: None,
            mobile_drawer_open: false,
            settings_mobile_detail: false,
            config,
            kit_theme,
            screen,
            route: ActiveRoute::NewChat,
            last_chat_route: None,
            backend: None,
            origin_input,
            me: None,
            connected: false,
            linked: false,
            connection_settled: false,
            agent: None,
            signing_in: false,
            auth_error,
            auth_link,
            #[cfg(target_arch = "wasm32")]
            service_return,
            start_link,
            on_screen: true,
            opening_address: false,
            banner_error: None,
            sessions: Vec::new(),
            snoozed_sessions: Vec::new(),
            archived_sessions: Vec::new(),
            sessions_loaded: false,
            groups: Vec::new(),
            group_overviews: HashMap::new(),
            group_overview_sync: HashMap::new(),
            mini_threads: HashMap::new(),
            group_dock: GroupDockState::default(),
            current: None,
            session_cache: HashMap::new(),
            session_cache_order: Vec::new(),
            loading_session: false,
            loading_older: false,
            chat_at_bottom: true,
            live: Live::default(),
            sending_now: HashMap::new(),
            outbox: Vec::new(),
            sent_images: HashMap::new(),
            command_notes: HashMap::new(),
            expanded_tools: HashSet::new(),
            copied_code: None,
            expanded_reasoning: HashSet::new(),
            expanded_system: HashSet::new(),
            expanded_handoff: HashSet::new(),
            clarify_answers: HashMap::new(),
            revealed_secrets: HashMap::new(),
            processes: Vec::new(),
            chat_find_open: false,
            chat_find_input: TextEdit::default(),
            chat_find_idx: 0,
            #[cfg(target_arch = "wasm32")]
            visible_bottom: None,
            composer: TextEdit::new(drafts.get("new").cloned().unwrap_or_default()),
            composer_menu_idx: 0,
            drafts,
            attachments: Vec::new(),
            drop_hover: false,
            commands: Vec::new(),
            default_model: None,
            machine_load: None,
            cache_warnings: Vec::new(),
            session_models: HashMap::new(),
            model_picks: ModelPicks::default(),
            new_chat_model: None,
            model_filter: TextEdit::default(),
            secret_dock_input: TextEdit::default(),
            secret_dock_revealed: false,
            dictation: DictationUiState::default(),
            next_client_id: 1,
            chat_files: Default::default(),
            modal: ActiveModal::None,
            popover: ActivePopover::None,
            version_trigger_hovered: false,
            version_popover_hovered: false,
            app_update: AppUpdateState::Idle,
            server_release: None,
            server_release_check: ReleaseCheckStatus::Idle,
            server_release_error: None,
            running_server_update: None,
            search_input: TextEdit::default(),
            search_hits: Vec::new(),
            search_loading: false,
            search_sel: 0,
            rename_input: TextEdit::default(),
            snooze_date_input: TextEdit::default(),
            snooze_time_input: TextEdit::default(),
            snooze_error: None,
            group_picker_input: TextEdit::default(),
            group_rename_input: TextEdit::default(),
            lightbox: LightboxState::new(),
            settings: SettingsState::default(),
            docs: DocsState::default(),
            requests: RequestsState::default(),
            machines: Default::default(),
            desktops: DesktopsState::default(),
            image_cache,
            avatar_image,
            antigravity_image,
            provider_icons: HashMap::new(),
            fetched_images: HashMap::new(),
            fetched_image_bytes: HashMap::new(),
            inflight_images: HashSet::new(),
            failed_images: HashSet::new(),
            demo_mode: false,
        }
    }

    pub fn attach_backend(&mut self, bridge: Arc<BackendBridge>) {
        self.backend = Some(bridge);
        if !self.demo_mode
            && !matches!(self.auth_link, Some(crate::links::AuthLink::Setup(_)))
            && let Some(origin) = self.config.origin.clone()
            && (cfg!(target_arch = "wasm32") || self.config.cookie.is_some())
        {
            self.send_cmd(BackendCmd::Connect {
                origin,
                cookie: self.config.cookie.clone(),
            });
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub fn passkey_sign_in(&mut self) {
        self.signing_in = true;
        self.auth_error = None;
        let origin = self.origin_str();
        match self.auth_link.clone() {
            Some(crate::links::AuthLink::Setup(token)) => self.send_cmd(BackendCmd::PasskeyCreate {
                origin,
                setup: Some(token),
            }),
            _ => self.send_cmd(BackendCmd::PasskeySignIn { origin }),
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub fn approve_desktop(&mut self) {
        if let Some(crate::links::AuthLink::Desktop(Some(link))) = self.auth_link.clone() {
            self.signing_in = true;
            self.auth_error = None;
            let origin = self.origin_str();
            self.send_cmd(BackendCmd::ApproveDesktop { origin, link });
        }
    }

    /// Leaves a sign-in address for the normal app.
    pub fn finish_auth_link(&mut self) {
        self.auth_link = None;
        self.signing_in = false;
        self.auth_error = None;
        #[cfg(target_arch = "wasm32")]
        crate::web_auth::clear_page_hash();
        if self.screen == Screen::ApproveDesktop {
            self.screen = Screen::Main;
        }
    }

    /// Web: keeps the address bar on the open chat, settings page or docs, so links, reloads and
    /// the back button land where you were.
    fn show_route_in_address(&self) {
        #[cfg(target_arch = "wasm32")]
        if !self.demo_mode && !self.opening_address && self.screen == Screen::Main {
            crate::web_auth::show_page_hash(&crate::links::route_hash(&self.route));
        }
    }

    pub fn send_cmd(&self, cmd: BackendCmd) {
        if !self.owner() && matches!(cmd, BackendCmd::LoadProcesses { .. } | BackendCmd::FetchFile { .. }) {
            return;
        }
        if let Some(ref b) = self.backend {
            b.send(cmd);
        }
    }

    pub fn origin_str(&self) -> String {
        self.config
            .origin
            .clone()
            .unwrap_or_else(|| DEFAULT_ORIGIN.to_owned())
    }

    pub fn set_theme(&mut self, pref: ThemePref) {
        self.config.theme = pref;
        self.kit_theme = crate::theme::nako_theme(pref);
        if !self.demo_mode {
            self.config.save();
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn set_notifications(&mut self, enabled: bool) {
        self.config.notifications = enabled;
        if !self.demo_mode {
            self.config.save();
        }
    }

    pub fn sidebar_progress(&self) -> f32 {
        self.sidebar_slide
            .as_ref()
            .map_or(f32::from(self.sidebar_open), |slide| slide.progress)
    }

    pub fn toggle_sidebar(&mut self, tx: &mut Tx) {
        let from = self.sidebar_progress();
        self.sidebar_slide = Some(SidebarSlide {
            start: tx.clock(),
            from,
            progress: from,
        });
        self.sidebar_drag_width = None;
        tx.request_poll();
        self.sidebar_open = !self.sidebar_open;
        self.config.sidebar_open = self.sidebar_open;
        self.save_sidebar_layout(tx);
    }

    pub fn poll_sidebar(&mut self, now: f64, tx: &mut Tx) -> bool {
        let Some(slide) = &mut self.sidebar_slide else { return false };
        let t = ((now - slide.start) / 0.18).clamp(0.0, 1.0) as f32;
        if t >= 1.0 {
            self.sidebar_slide = None;
        } else {
            let eased = rune::Easing::cubic(0.25, 0.72, 0.25, 1.0).eval(t);
            let goal = f32::from(self.sidebar_open);
            slide.progress = slide.from + (goal - slide.from) * eased;
            tx.wake_after(std::time::Duration::ZERO);
        }
        self.sidebar_layout_changed(tx);
        true
    }

    pub fn save_sidebar_layout(&self, tx: &mut Tx) {
        if !self.demo_mode {
            self.config.save();
        }
        self.sidebar_layout_changed(tx);
    }

    pub fn sidebar_layout_changed(&self, tx: &mut Tx) {
        tx.instant();
        if self.chat_at_bottom && matches!(self.route, ActiveRoute::Chat(_)) {
            tx.scroll_to_bottom_instant("chat-scroll");
        }
    }

    pub fn cache_session(&mut self, session: OpenSession) {
        if self.demo_mode || session.session.is_empty() {
            return;
        }
        const MAX_CACHED_SESSIONS: usize = 20;
        let id = session.session.clone();
        self.session_cache.insert(id.clone(), session);
        self.session_cache_order.retain(|x| x != &id);
        self.session_cache_order.push(id);
        while self.session_cache_order.len() > MAX_CACHED_SESSIONS {
            let oldest = self.session_cache_order.remove(0);
            self.session_cache.remove(&oldest);
        }
    }

    pub fn invalidate_cached_session(&mut self, session_id: &str) {
        self.session_cache.remove(session_id);
        self.session_cache_order.retain(|x| x != session_id);
    }

    pub fn open_mobile_drawer(&mut self) {
        self.close_popovers();
        self.mobile_drawer_open = true;
    }

    pub fn close_mobile_drawer(&mut self) {
        if self.mobile_drawer_open {
            self.mobile_drawer_open = false;
            self.close_popovers();
        }
    }

    pub fn submit_origin(&mut self) {
        let normalized = normalize_origin(&self.origin_input.text);
        if normalized.is_empty() {
            self.auth_error = Some("Enter a portal server URL.".to_owned());
            return;
        }
        self.auth_error = None;
        self.origin_input = TextEdit::new(normalized.clone());
        self.config.origin = Some(normalized.clone());
        self.config.save();
        if self.config.cookie.is_some() {
            self.screen = Screen::Main;
            self.send_cmd(BackendCmd::Connect {
                origin: normalized,
                cookie: self.config.cookie.clone(),
            });
        } else {
            self.screen = Screen::SignIn;
            self.start_browser_signin();
        }
    }

    pub fn start_browser_signin(&mut self) {
        let origin = normalize_origin(&self.origin_input.text);
        let origin = if origin.is_empty() {
            self.origin_str()
        } else {
            origin
        };
        self.config.origin = Some(origin.clone());
        self.config.save();
        self.signing_in = true;
        self.auth_error = None;
        self.screen = Screen::SignIn;
        self.send_cmd(BackendCmd::StartSignIn { origin });
    }

    pub fn cancel_signin(&mut self) {
        self.signing_in = false;
        self.send_cmd(BackendCmd::CancelSignIn);
    }

    pub fn save_server(&mut self, tx: &mut Tx) {
        let raw = self.settings.server_input.text.trim();
        let origin = normalize_origin(raw);
        if raw.split_once("://").is_some_and(|(scheme, _)| !matches!(scheme, "http" | "https"))
            || !url::Url::parse(&origin).is_ok_and(|url| url.has_host() && matches!(url.scheme(), "http" | "https"))
        {
            self.settings.page_error = Some("Enter a valid portal server URL.".into());
            return;
        }
        self.settings.editing_server = false;
        self.settings.page_error = None;
        if origin == self.origin_str() {
            return;
        }
        #[cfg(target_arch = "wasm32")]
        if let Err(err) = tx.open_url_same_tab(&origin) {
            self.settings.page_error = Some(err.to_string());
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.sign_out(tx);
            self.origin_input = TextEdit::new(origin);
            self.start_browser_signin();
        }
    }

    pub fn change_server(&mut self) {
        self.send_cmd(BackendCmd::Disconnect);
        self.clear_login();
        self.signing_in = false;
        self.send_cmd(BackendCmd::CancelSignIn);
        self.screen = Screen::Connect;
    }

    fn clear_login(&mut self) {
        self.config.cookie = None;
        self.config.last_session = None;
        self.config.save();
        #[cfg(target_arch = "wasm32")]
        crate::web_auth::clear_page_hash();
        crate::config::save_drafts(&HashMap::new());
        let mut fresh = Self::new(self.waker.clone());
        fresh.config = self.config.clone();
        fresh.settings.usage_generation = self.settings.usage_generation + 1;
        fresh.access.invalidate(&self.access);
        fresh.requests.seq = self.requests.seq + 1;
        fresh.requests.conversation_seq = self.requests.conversation_seq + 1;
        #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
        {
            self.machines.set_sharing(false);
            fresh.machines.tray = self.machines.tray.take();
        }
        fresh.backend = self.backend.take();
        fresh.screen = Screen::SignIn;
        fresh.app_update = self.app_update.clone();
        *self = fresh;
    }

    pub fn sign_out(&mut self, tx: &mut Tx) {
        tx.set_title("Nako");
        self.close_account_signin();
        self.send_cmd(BackendCmd::SignOut);
        self.clear_login();
    }

    pub fn close_popovers(&mut self) {
        self.popover = ActivePopover::None;
        self.version_trigger_hovered = false;
        self.version_popover_hovered = false;
    }

    fn confirm(&mut self, message: &'static str, tx: &mut Tx) {
        let (key, title, width) = match &self.modal {
            ActiveModal::AccountSignin { slug, .. } => ("account-signin", self.signin_title(slug), 440.0),
            ActiveModal::EditPreset(_) => ("preset-editor-dialog", "Model preset", 480.0),
            ActiveModal::NewSecret { .. } => ("new-secret-dialog", "Add secret", 420.0),
            ActiveModal::SecretDetail { name, .. } => ("secret-detail-dialog", name.as_str(), 440.0),
            ActiveModal::ProviderDetail { slug, .. } => {
                let provider = self.settings.providers.iter().flatten().find(|p| p.slug == *slug);
                ("provider-detail-dialog", provider.map_or(slug.as_str(), |p| &p.label), 440.0)
            }
            ActiveModal::CustomProvider { slug } => {
                let provider = self.settings.providers.iter().flatten().find(|p| Some(&p.slug) == slug.as_ref());
                ("custom-provider-dialog", provider.map_or("OpenAI-compatible", |p| p.label.as_str()), 460.0)
            }
            ActiveModal::ModuleSettings { name } => {
                let module = self.settings.modules.iter().flatten().find(|m| m.name == *name);
                ("module-dialog", module.map_or(name.as_str(), |m| &m.title), 480.0)
            }
            _ => return,
        };
        let title = title.to_owned();
        let back_to_presets = matches!(self.modal, ActiveModal::EditPreset(_))
            && std::mem::take(&mut self.settings.preset_editor_from_manage);
        // Closing an active sign-in cancels the attempt. It has already succeeded.
        if !matches!(self.modal, ActiveModal::AccountSignin { .. }) {
            self.close_modal();
        }
        let until = tx.clock() + 1.0;
        self.modal = ActiveModal::Confirmed { key, width, title, message, until, back_to_presets };
        tx.announce(message, rune::LiveRegion::Polite);
        tx.wake_at(until);
    }

    pub fn poll_feedback(&mut self, now: f64) -> bool {
        let code_expired = self.copied_code.as_mut().is_some_and(|(_, state)| state.poll(now));
        if code_expired {
            self.copied_code = None;
        }
        let count = self.settings.feedback.len();
        if self.route == ActiveRoute::Settings(SettingsPage::Mcp) && self.settings.mcp_tab == 2
            && matches!(self.settings.feedback.get(&Setting::AddServer), Some(Feedback::Done(until)) if now >= *until)
        {
            self.settings.mcp_tab = 0;
        }
        self.settings.feedback.retain(|_, f| !matches!(f, Feedback::Done(until) if now >= *until));
        if matches!(self.modal, ActiveModal::Confirmed { until, .. } if now >= until) {
            self.close_modal();
            return true;
        }
        self.settings.build_copy.poll(now) || code_expired || count != self.settings.feedback.len()
    }

    pub fn setting_result(&mut self, setting: Setting, result: Result<(), String>, tx: &mut Tx) {
        let feedback = match result {
            Ok(()) => {
                let until = tx.clock() + 1.0;
                tx.wake_at(until);
                Feedback::Done(until)
            }
            Err(error) => Feedback::Error(error),
        };
        self.settings.feedback.insert(setting, feedback);
    }

    // A late save must not complete a different edit, even of the same item.
    fn reset_form(&mut self) {
        self.settings.form += 1;
        self.settings.saving = false;
        self.settings.form_error = None;
    }

    pub fn close_modal(&mut self) {
        if matches!(self.modal, ActiveModal::Access(_)) && self.access.busy {
            return;
        }
        if let ActiveModal::Access(dialog) = &mut self.modal {
            use crate::access::AccessDialog;
            self.access.error = None;
            self.access.clear_inputs();
            if let AccessDialog::Prompt { user, role, .. } = dialog {
                self.access.cancel_prompt();
                *dialog = AccessDialog::User { user: Some(user.clone()), role: *role };
                return;
            }
            if let AccessDialog::Connection { back, .. } = dialog
                && let Some((user, role)) = back.take()
            {
                *dialog = AccessDialog::User { user: Some(user), role };
                return;
            }
        }
        if matches!(self.modal, ActiveModal::Confirmed { back_to_presets: true, .. }) {
            self.open_manage_presets();
            return;
        }
        if matches!(self.modal, ActiveModal::NewSecret { module_field: Some(_) }) && self.settings.saving {
            return;
        }
        self.reset_form();
        if let ActiveModal::ModuleSetup { name, .. } = &self.modal {
            self.modal = ActiveModal::ModuleSettings { name: name.clone() };
            return;
        }
        if matches!(self.popover, ActivePopover::SnoozedActions(_)) {
            self.close_popovers();
        }
        if let ActiveModal::NewSecret { module_field } = &self.modal {
            let back = module_field.as_ref().map(|(name, _)| name.clone());
            self.settings.new_secret_value = TextEdit::default();
            self.settings.new_secret_revealed = false;
            if let Some(name) = back {
                self.modal = ActiveModal::ModuleSettings { name };
                return;
            }
        }
        self.close_account_signin();
        if matches!(self.modal, ActiveModal::ProviderDetail { .. }) {
            self.settings.provider_key_input = TextEdit::default();
        }
        if matches!(self.modal, ActiveModal::SecretDetail { .. }) {
            self.settings.secret_replace_input = TextEdit::default();
        }
        if matches!(self.modal, ActiveModal::CustomProvider { .. }) {
            self.settings.custom_key = TextEdit::default();
        }
        self.lightbox.reset();
        self.disconnect_viewer();
        if matches!(self.modal, ActiveModal::Video) {
            self.chat_files.video = None;
        }
        self.modal = if self.chat_files.return_to_grid
            && matches!(
                self.modal,
                ActiveModal::Lightbox { .. } | ActiveModal::Attachment(_) | ActiveModal::Video
            ) {
            ActiveModal::ChatFiles
        } else {
            ActiveModal::None
        };
        self.chat_files.return_to_grid = false;
    }

    pub fn server_update_ready(&self) -> bool {
        self.server_release
            .as_ref()
            .is_some_and(|r| r.available && r.latest.is_some() && !r.updating)
    }

    pub fn app_update_ready(&self) -> bool {
        matches!(self.app_update, AppUpdateState::Ready { .. })
    }

    pub fn any_update_ready(&self) -> bool {
        self.server_update_ready() || self.app_update_ready()
    }

    pub fn server_release_error_text(&self) -> Option<&str> {
        self.server_release_error
            .as_deref()
            .or_else(|| self.server_release.as_ref().and_then(|r| r.error.as_deref()))
    }

    pub fn check_app_update(&mut self) {
        if self.demo_mode || cfg!(target_arch = "wasm32") {
            return;
        }
        if matches!(
            self.app_update,
            AppUpdateState::Checking
                | AppUpdateState::Downloading { .. }
                | AppUpdateState::Installing { .. }
        ) {
            return;
        }
        self.send_cmd(BackendCmd::CheckAppUpdate { manual: true });
    }

    pub fn check_updates(&mut self) {
        if !self.demo_mode
            && self.server_release.is_some()
            && self.server_release_check != ReleaseCheckStatus::Checking
        {
            self.send_cmd(BackendCmd::CheckServerRelease);
        }
        self.check_app_update();
    }

    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    pub fn record_window_placement(&mut self, placement: rune::WindowPlacement) {
        if self.demo_mode {
            return;
        }
        let saved = crate::config::SavedWindowPlacement::from(placement);
        if !saved.has_valid_size() {
            return;
        }
        if placement.minimized && placement.restore.is_none() {
            return;
        }
        self.config.window_placement = Some(saved);
    }

    #[cfg_attr(any(target_arch = "wasm32", target_os = "android"), allow(dead_code))]
    pub fn save_session_state(&self) {
        if !self.demo_mode {
            self.config.save();
        }
    }

    pub fn install_pending_updates(&mut self) {
        let install_server = self.server_update_ready();
        let app_ready = match self.app_update.clone() {
            AppUpdateState::Ready {
                version,
                staged_path,
                ..
            } => Some((version, staged_path)),
            _ => None,
        };
        if !install_server && app_ready.is_none() {
            return;
        }
        self.close_popovers();
        self.close_modal();
        if install_server {
            self.server_release_error = None;
        }
        // Android owns the confirmation and can return without installing. Leave
        // the update ready for another tap instead of blocking on a desktop restart.
        #[cfg(target_os = "android")]
        if let Some((version, staged_path)) = &app_ready {
            self.save_session_state();
            if !std::path::Path::new(staged_path).is_file() {
                self.app_update = AppUpdateState::Idle;
                self.check_app_update();
                return;
            }
            if let Err(e) = std::fs::write(std::env::temp_dir().join("install.request"), version) {
                self.banner_error = Some(format!("Couldn't start Android update: {e}"));
                return;
            }
            if install_server {
                self.send_cmd(BackendCmd::StartServerReleaseUpdate);
            }
            return;
        }
        if let Some((version, staged_path)) = app_ready {
            self.save_session_state();
            self.app_update = AppUpdateState::Installing {
                version: version.clone(),
            };
            self.send_cmd(BackendCmd::InstallAppUpdate {
                staged_path,
                version,
                update_server_first: install_server,
            });
        } else if install_server {
            self.send_cmd(BackendCmd::StartServerReleaseUpdate);
        }
    }

    pub fn signin_title<'a>(&'a self, slug: &'a str) -> &'a str {
        if slug == "antigravity" { return "Google Antigravity"; }
        self.settings.providers.iter().flatten().find(|p| p.slug == slug)
            .map_or(slug, |p| &p.label)
    }

    fn close_account_signin(&mut self) {
        if let ActiveModal::AccountSignin { slug, step } = &self.modal {
            if let Some(attempt) = step.attempt() {
                self.send_cmd(BackendCmd::CancelAccountSignin { slug: slug.clone(), attempt: attempt.to_owned() });
            }
            self.settings.signin_code = TextEdit::default();
        }
    }

    pub fn start_account_signin(&mut self, slug: String) {
        self.settings.signin_form += 1;
        let form = self.settings.signin_form;
        self.settings.signin_code = TextEdit::default();
        self.modal = ActiveModal::AccountSignin { slug: slug.clone(), step: AccountSignin::Starting(form) };
        self.send_cmd(BackendCmd::StartAccountSignin { form, slug });
    }

    pub fn open_account_link(&mut self, tx: &mut Tx) {
        let ActiveModal::AccountSignin { step, .. } = &self.modal else { return };
        let (id, url) = match step {
            AccountSignin::Paste { attempt, url, .. } | AccountSignin::Device { attempt, url, .. } => (attempt.clone(), url),
            _ => return,
        };
        let open = tx.open_url_redacted_then(url, move |s: &mut AppState, result, tx| {
            let ActiveModal::AccountSignin { step, .. } = &mut s.modal else { return };
            if step.attempt() != Some(&id) { return; }
            if result.is_err() {
                s.account_signin_failed("Could not open the sign-in page in your browser.".into());
            } else if let AccountSignin::Paste { opened, .. } = step {
                *opened = true;
                tx.focus_when_shown("signin-code", false);
            }
        });
        if open.is_err() {
            self.account_signin_failed("Invalid sign-in link.".into());
        }
    }

    fn account_signin_failed(&mut self, error: String) {
        self.close_account_signin();
        if let ActiveModal::AccountSignin { step, .. } = &mut self.modal {
            *step = AccountSignin::Failed(error);
        }
    }

    pub fn finish_account_signin(&mut self) {
        let ActiveModal::AccountSignin { slug, step } = &mut self.modal else { return };
        let AccountSignin::Paste { attempt, .. } = step else { return };
        let code = self.settings.signin_code.text.trim().to_owned();
        if code.is_empty() { return; }
        self.settings.signin_code = TextEdit::default();
        let cmd = BackendCmd::FinishAccountSignin { slug: slug.clone(), attempt: attempt.clone(), code };
        *step = AccountSignin::Finishing(attempt.clone());
        self.send_cmd(cmd);
    }

    pub fn poll_account_signin(&mut self, now: f64) {
        let ActiveModal::AccountSignin { slug, step: AccountSignin::Device { attempt, poll_at, .. } } = &mut self.modal else { return };
        if poll_at.is_some_and(|due| now >= due) {
            *poll_at = None;
            let cmd = BackendCmd::PollAccountSignin { slug: slug.clone(), attempt: attempt.clone() };
            self.send_cmd(cmd);
        }
    }

    pub fn save_provider_key(&mut self, tx: &mut Tx) {
        let ActiveModal::ProviderDetail { slug, .. } = &self.modal else { return };
        let value = self.settings.provider_key_input.text.trim().to_owned();
        if value.is_empty() || self.settings.saving { return; }
        self.settings.saving = true;
        self.settings.form_error = None;
        let form = self.settings.form;
        if self.demo_mode {
            self.apply_event(BackendEvent::FormSaved(form, Ok(())), tx);
        } else {
            self.send_cmd(BackendCmd::SetProviderKey { form, slug: slug.clone(), value });
        }
    }

    pub fn open_provider_detail(&mut self, slug: String) {
        self.reset_form();
        if self.owner() && slug == "antigravity" {
            self.start_account_signin(slug);
            return;
        }
        self.settings.provider_key_input = TextEdit::default();
        self.settings.provider_key_revealed = false;
        self.modal = ActiveModal::ProviderDetail {
            slug,
            replacing: false,
        };
    }

    pub fn open_add_provider(&mut self) {
        self.settings.add_provider_filter = TextEdit::default();
        self.modal = ActiveModal::AddProvider;
    }

    pub fn open_custom_provider(&mut self, slug: Option<String>) {
        let prov = slug.as_ref().and_then(|slug| {
            self.settings
                .providers
                .as_ref()
                .and_then(|list| list.iter().find(|p| &p.slug == slug))
                .cloned()
        });
        let prov = prov.as_ref();
        let icon_image = slug.as_ref().and_then(|s| self.provider_icons.get(s).cloned());
        let st = &mut self.settings;
        st.custom_name = TextEdit::new(prov.map_or("", |p| p.label.as_str()));
        st.custom_url = TextEdit::new(prov.and_then(|p| p.base_url.as_deref()).unwrap_or(""));
        st.custom_key = TextEdit::default();
        st.custom_key_revealed = false;
        st.custom_key_cleared = false;
        st.custom_models = prov.map_or_else(Vec::new, |p| {
            p.models
                .iter()
                .flatten()
                .map(|m| TextEdit::new(m))
                .collect()
        });
        st.custom_icon = prov.and_then(|p| p.icon.clone()).unwrap_or_default();
        st.custom_icon_image = icon_image;
        st.custom_error = None;
        st.custom_saving = false;
        st.custom_form += 1;
        st.custom_icon_loading = false;
        self.modal = ActiveModal::CustomProvider { slug };
    }

    /// The `POST /api/providers/custom` body for the open form. An edit leaves the saved key
    /// alone unless the user typed a new one or cleared it.
    pub fn custom_provider_body(&self, slug: Option<&str>) -> Result<CustomProviderInput, String> {
        let st = &self.settings;
        let label = st.custom_name.text.trim();
        let base_url = st.custom_url.text.trim();
        if label.is_empty() {
            return Err("Add a provider name.".to_owned());
        }
        if base_url.is_empty() {
            return Err("Add the base URL.".to_owned());
        }
        let models = st
            .custom_models
            .iter()
            .map(|m| m.text.trim())
            .filter(|m| !m.is_empty())
            .map(str::to_owned)
            .collect();
        let key = st.custom_key.text.trim();
        let api_key = if !key.is_empty() {
            Some(key.to_owned())
        } else if slug.is_some() && st.custom_key_cleared {
            Some(String::new())
        } else {
            None
        };
        Ok(CustomProviderInput {
            slug: slug.map(str::to_owned),
            label: label.to_owned(),
            base_url: base_url.to_owned(),
            models: Some(models),
            icon: Some(st.custom_icon.clone()),
            api_key,
        })
    }

    pub fn save_custom_provider(&mut self, slug: Option<String>) {
        if self.settings.custom_saving || self.settings.custom_icon_loading {
            return;
        }
        match self.custom_provider_body(slug.as_deref()) {
            Ok(body) => {
                self.settings.custom_error = None;
                self.settings.custom_saving = true;
                self.send_cmd(BackendCmd::SaveCustomProvider {
                    form: self.settings.custom_form,
                    body,
                });
            }
            Err(msg) => self.settings.custom_error = Some(msg),
        }
    }

    pub fn pick_custom_provider_icon(&mut self, tx: &mut Tx) {
        if self.settings.custom_icon_loading || self.settings.custom_saving {
            return;
        }
        let form = self.settings.custom_form;
        let opts = FileDialogOptions::new().filter("Images", &["png", "jpg", "jpeg", "gif", "webp"]);
        tx.pick_file(opts, move |s: &mut AppState, res, _| match res {
            _ if s.settings.custom_form != form => {}
            Ok(Some(handle)) => {
                s.settings.custom_icon_loading = true;
                s.send_cmd(BackendCmd::LoadProviderIcon { form, handle });
            }
            Ok(None) => {}
            Err(err) => s.settings.custom_error = Some(format!("Could not open file picker: {err}")),
        });
    }

    /// Decodes the icons that provider and model rows carry so marks can draw them.
    fn remember_provider_icons<'a>(&mut self, rows: impl IntoIterator<Item = (&'a str, &'a str)>) {
        use base64::Engine;
        for (slug, icon) in rows {
            if icon.is_empty() {
                self.provider_icons.remove(slug);
                continue;
            }
            if let Ok(png) = base64::engine::general_purpose::STANDARD.decode(icon) {
                let img = self.image_cache.load(png);
                self.provider_icons.insert(slug.to_owned(), img);
            }
        }
    }

    pub fn replace_secret(&mut self, name: String, note: String, tx: &mut Tx) {
        let value = self.settings.secret_replace_input.text.clone();
        if value.is_empty() || self.settings.saving {
            return;
        }
        self.settings.saving = true;
        self.settings.form_error = None;
        let form = self.settings.form;
        if self.demo_mode {
            self.apply_event(BackendEvent::SecretCreated(form, Ok(name)), tx);
        } else {
            self.send_cmd(BackendCmd::SaveSecret { name, value, note, form, create: false });
        }
    }

    pub fn open_secret_detail(&mut self, name: String) {
        self.reset_form();
        self.settings.feedback.remove(&Setting::CopySecret(name.clone()));
        self.settings.secret_replace_input = TextEdit::default();
        self.settings.secret_replace_revealed = false;
        self.modal = ActiveModal::SecretDetail {
            name,
            replacing: false,
        };
    }

    pub fn open_module_settings(&mut self, name: String, turn_on: bool) {
        let modules = self.settings.modules.as_deref().unwrap_or_default();
        let Some(module) = modules.iter().find(|m| m.name == name) else {
            return;
        };
        let has = |kind: ModuleFieldKind| module.fields.iter().any(|f| f.kind == kind);
        if has(ModuleFieldKind::Secret) {
            self.send_cmd(BackendCmd::LoadSecrets);
        }
        if has(ModuleFieldKind::Preset) {
            self.send_cmd(BackendCmd::RefreshModelPicks);
        }
        self.settings.module_form = ModuleForm::new(module, turn_on);
        self.reset_form();
        self.modal = ActiveModal::ModuleSettings { name };
    }

    pub fn lookup_module_account(&mut self, field: String, id: String) {
        let ActiveModal::ModuleSettings { name } = &self.modal else { return };
        let form = &mut self.settings.module_form;
        if let Some(picker) = form.pickers.get_mut(&field) {
            picker.close();
        }
        self.settings.account_request += 1;
        let request = self.settings.account_request;
        form.error = None;
        form.account_lookup = Some((request, field));
        self.send_cmd(BackendCmd::LookupModuleAccount { name: name.clone(), id, request });
    }

    pub fn save_module_settings(&mut self, name: String) {
        let form = &mut self.settings.module_form;
        form.error = None;
        form.saving = true;
        let settings = form.settings();
        let enabled = form.turn_on.then_some(true);
        self.send_cmd(BackendCmd::SetModule {
            form: Some(self.settings.form),
            name,
            enabled,
            settings: Some(settings),
        });
    }

    fn editing_module(&self, name: &str) -> bool {
        matches!(&self.modal, ActiveModal::ModuleSettings { name: open } if open == name)
    }

    pub fn open_new_secret(&mut self, initial_name: String) {
        self.settings.new_secret_name = TextEdit::new(initial_name);
        self.settings.new_secret_note = TextEdit::default();
        self.settings.new_secret_value = TextEdit::default();
        self.settings.new_secret_revealed = false;
        self.reset_form();
        self.modal = ActiveModal::NewSecret { module_field: None };
    }

    pub fn open_module_secret(&mut self, field: String) {
        let ActiveModal::ModuleSettings { name } = &self.modal else {
            return;
        };
        let name = name.clone();
        if let Some(picker) = self.settings.module_form.pickers.get_mut(&field) {
            picker.close();
        }
        self.open_new_secret(String::new());
        self.modal = ActiveModal::NewSecret {
            module_field: Some((name, field)),
        };
    }

    pub fn save_new_secret(&mut self, tx: &mut Tx) {
        let ActiveModal::NewSecret { module_field } = &self.modal else {
            return;
        };
        if self.settings.saving {
            return;
        }
        let name = self.settings.new_secret_name.text.trim().to_owned();
        let value = self.settings.new_secret_value.text.clone();
        let note = self.settings.new_secret_note.text.trim().to_owned();
        let create = module_field.is_some();
        if name.is_empty() || value.is_empty() {
            self.settings.form_error = Some("Enter both a secret name and value.".to_owned());
            return;
        }
        self.settings.form_error = None;
        if self.demo_mode {
            let list = self.settings.secrets.get_or_insert_with(Vec::new);
            if create && list.iter().any(|secret| secret.name == name) {
                self.settings.form_error = Some("That name already exists.".to_owned());
                return;
            }
            let now = chrono::Utc::now().timestamp() as f64;
            list.push(SecretInfo {
                name: name.clone(),
                note,
                origin: "you".into(),
                created_at: now,
                updated_at: now,
            });
            self.revealed_secrets.remove(&name);
            self.finish_new_secret(name, tx);
        } else {
            self.settings.saving = true;
            self.send_cmd(BackendCmd::SaveSecret {
                name, value, note, create, form: self.settings.form,
            });
        }
    }

    fn finish_new_secret(&mut self, name: String, tx: &mut Tx) {
        if let ActiveModal::NewSecret {
            module_field: Some((_, field)),
        } = &self.modal
        {
            self.settings
                .module_form
                .values
                .insert(field.clone(), Some(ModuleValue::Text(name)));
            self.close_modal();
        } else {
            self.confirm("Secret saved", tx);
        }
    }

    pub fn open_lightbox(&mut self, items: Vec<LightboxItem>, index: usize, tx: &mut Tx) {
        if items.is_empty() {
            return;
        }
        let clamped = index.min(items.len() - 1);
        self.lightbox.reset();
        self.modal = ActiveModal::Lightbox {
            items,
            index: clamped,
        };
        tx.focus_when_shown(LIGHTBOX_KEY, false);
    }

    pub fn step_lightbox(&mut self, delta: isize) {
        if matches!(self.modal, ActiveModal::Attachment(_)) {
            self.step_preview(delta);
            return;
        }
        let ActiveModal::Lightbox { items, index } = &mut self.modal else {
            return;
        };
        if items.is_empty() {
            return;
        }
        let next = (*index as isize + delta).clamp(0, items.len().saturating_sub(1) as isize)
            as usize;
        if next == *index {
            return;
        }
        *index = next;
        let url = items[next].url.clone();
        self.lightbox.reset();
        if !self.fetched_images.contains_key(&url)
            && !self.failed_images.contains(&url)
            && self.inflight_images.insert(url.clone())
        {
            self.send_cmd(BackendCmd::FetchFile { url });
        }
    }

    pub fn download_lightbox_image(&mut self, url: String, name: String, tx: &mut Tx) {
        let Some(bytes) = self.fetched_image_bytes.get(&url).cloned() else {
            self.download_chat_file(url, name, tx);
            return;
        };
        Self::save_file(bytes, name, tx);
    }

    pub fn download_chat_file(&mut self, url: String, name: String, tx: &mut Tx) {
        if !crate::api::is_file(&url) {
            return;
        }
        let url = format!("{url}&download=1");
        #[cfg(target_arch = "wasm32")]
        {
            let _ = tx;
            self.send_cmd(BackendCmd::DownloadFile { url, target: name });
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut opts = FileDialogOptions::new();
            opts.file_name = Some(name);
            tx.pick_save_file(opts, move |s: &mut AppState, res, _| match res {
                Ok(Some(handle)) => s.send_cmd(BackendCmd::DownloadFile { url, target: handle }),
                Ok(None) => {}
                Err(err) => s.download_failed(format!("Could not save file: {err}")),
            });
        }
    }

    fn download_failed(&mut self, error: String) {
        if matches!(
            self.modal,
            ActiveModal::ChatFiles | ActiveModal::Attachment(_) | ActiveModal::Lightbox { .. } | ActiveModal::Video
        ) {
            self.chat_files.return_to_grid = false;
            self.close_modal();
        }
        self.banner_error = Some(error);
    }

    pub fn save_file<T: AsRef<[u8]> + Send + Sync + ?Sized + 'static>(
        bytes: Arc<T>,
        name: String,
        tx: &mut Tx,
    ) {
        let mut opts = FileDialogOptions::new();
        opts.file_name = Some(name);
        tx.pick_save_file(opts, move |s: &mut AppState, res, _| match res {
            Ok(Some(handle)) => {
                let finish = |result: std::io::Result<()>| {
                    if let Err(err) = result && let Some(app) = crate::app_handle() {
                        app.update(move |s, _| s.download_failed(format!("Could not save file: {err}")));
                    }
                };
                #[cfg(target_arch = "wasm32")]
                wasm_bindgen_futures::spawn_local(async move {
                    finish(handle.write(bytes.as_ref().as_ref()).await);
                });
                #[cfg(not(target_arch = "wasm32"))]
                std::thread::spawn(move || finish(handle.write_bytes(bytes.as_ref().as_ref())));
            }
            Ok(None) => {}
            Err(err) => s.download_failed(format!("Could not save file: {err}")),
        });
    }

    fn clear_live_tool_expansions(&mut self, session: &str) {
        let prefix = format!("live-tools-{session}-");
        self.expanded_tools.retain(|key| !key.starts_with(&prefix));
    }

    pub fn open_new_chat(&mut self, tx: &mut Tx) {
        self.save_current_draft();
        if let Some(prev) = self.current.take() {
            self.cache_session(prev);
        }
        self.mobile_drawer_open = false;
        self.reset_chat_files();
        self.route = ActiveRoute::NewChat;
        if !self.demo_mode {
            self.config.last_session = None;
        }
        self.live = Live::default();
        self.loading_session = false;
        self.loading_older = false;
        self.chat_at_bottom = true;
        self.chat_find_open = false;
        self.processes.clear();
        self.group_dock = GroupDockState::default();
        self.close_popovers();
        self.restore_draft("new");
        self.send_cmd(BackendCmd::Watch {
            session: None,
            looking: self.on_screen,
        });
        tx.settle();
        tx.set_title("Nako");
        tx.focus_when_shown("composer-input", false);
        self.show_route_in_address();
    }

    pub fn open_session(&mut self, id: String, tx: &mut Tx) {
        self.mobile_drawer_open = false;
        if matches!(&self.route, ActiveRoute::Chat(cur) if cur == &id)
            && self.current.as_ref().is_some_and(|c| c.session == id)
        {
            return;
        }
        self.save_current_draft();
        if !self.demo_mode
            && let Some(prev) = self.current.take()
        {
            self.cache_session(prev);
        }
        self.reset_chat_files();
        self.route = ActiveRoute::Chat(id.clone());
        self.load_member_chat_model();
        self.show_route_in_address();
        self.last_chat_route = Some(id.clone());
        if !self.demo_mode {
            self.config.last_session = Some(id.clone());
        }
        self.loading_older = false;
        self.chat_at_bottom = true;
        self.live = Live::default();
        self.chat_find_open = false;
        self.processes.clear();
        if matches!(self.modal, ActiveModal::ProcessLog { .. }) {
            self.modal = ActiveModal::None;
        }
        self.secret_dock_input = TextEdit::default();
        self.secret_dock_revealed = false;
        self.group_dock = GroupDockState::default();
        self.close_popovers();
        self.restore_draft(&id);
        tx.settle();

        let mut switched_title = None;
        if let Some(row) = self.sessions.iter_mut().find(|r| r.id == id) {
            row.finished = false;
            row.unread = false;
            switched_title = Some(row.title.clone());
            tx.set_title(format!("{} - Nako", row.title));
        }

        if self.demo_mode {
            self.loading_session = false;
            if let Some(ref mut cur) = self.current {
                cur.session = id.clone();
                if let Some(title) = switched_title {
                    cur.title = title;
                }
            }
        } else if let Some(mut cached) = self.session_cache.get(&id).cloned() {
            if cached.title.is_empty()
                && let Some(title) = switched_title
            {
                cached.title = title;
            }
            let since = cached.effective_refresh_from();
            if cached.running
                && let Some(live) = cached.live.clone()
            {
                self.live = live;
            }
            self.current = Some(cached);
            self.loading_session = false;
            self.sync_chat_files();
            tx.scroll_to_bottom_instant("chat-scroll");
            self.send_cmd(BackendCmd::Watch {
                session: Some(id.clone()),
                looking: self.on_screen,
            });
            self.send_cmd(BackendCmd::LoadSession {
                id,
                refresh: true,
                since,
            });
            self.ensure_group_overview(false);
        } else {
            self.current = None;
            self.loading_session = true;
            self.send_cmd(BackendCmd::Watch {
                session: Some(id.clone()),
                looking: self.on_screen,
            });
            self.send_cmd(BackendCmd::LoadSession {
                id,
                refresh: false,
                since: None,
            });
            self.ensure_group_overview(false);
        }
    }

    pub fn refresh_session(&self, id: String) {
        let since = self
            .current
            .as_ref()
            .filter(|c| c.session == id)
            .and_then(OpenSession::effective_refresh_from);
        self.send_cmd(BackendCmd::LoadSession {
            id,
            refresh: true,
            since,
        });
    }

    pub fn load_older(&mut self) {
        if self.loading_older || self.loading_session || self.demo_mode {
            return;
        }
        let Some(ref cur) = self.current else {
            return;
        };
        if !matches!(&self.route, ActiveRoute::Chat(id) if id == &cur.session) {
            return;
        }
        let Some(before) = cur.older_cursor() else {
            return;
        };
        self.loading_older = true;
        self.send_cmd(BackendCmd::LoadOlder {
            id: cur.session.clone(),
            before,
        });
    }

    pub fn open_settings(&mut self, page: SettingsPage, tx: &mut Tx) {
        self.open_settings_inner(page, true, tx);
    }

    /// The chat the Performance page shows, or None for every chat.
    fn timings_session(&self) -> Option<String> {
        self.last_chat_route
            .clone()
            .filter(|_| !self.settings.timings_all)
    }

    pub fn load_timings(&mut self, before: Option<f64>) {
        self.settings.timings_loading = true;
        self.send_cmd(BackendCmd::LoadTimings {
            session: self.timings_session(),
            before,
        });
    }

    pub fn show_all_timings(&mut self, all: bool) {
        self.settings.timings_all = all;
        self.settings.timings.clear();
        self.settings.timings_before = None;
        self.load_timings(None);
    }

    pub fn open_settings_menu(&mut self, tx: &mut Tx) {
        let page = match self.route {
            ActiveRoute::Settings(p) => p,
            _ => SettingsPage::General,
        };
        self.open_settings_inner(page, false, tx);
    }

    fn open_settings_inner(&mut self, page: SettingsPage, mobile_detail: bool, tx: &mut Tx) {
        if !self.settings_allowed(page) {
            return;
        }
        if let ActiveRoute::Chat(ref id) = self.route {
            self.last_chat_route = Some(id.clone());
        }
        self.save_current_draft();
        self.mobile_drawer_open = false;
        self.settings_mobile_detail = mobile_detail;
        self.reset_chat_files();
        self.route = ActiveRoute::Settings(page);
        self.settings.page_error = None;
        self.settings.feedback.retain(|_, f| matches!(f, Feedback::Pending));
        self.close_popovers();
        tx.settle();
        tx.set_title(format!("Settings · {} - Nako", page.label()));
        self.show_route_in_address();
        if !self.demo_mode {
            self.load_settings_page(page, false);
        }
    }

    fn open_page(&mut self, route: ActiveRoute, title: &str, tx: &mut Tx) {
        if let ActiveRoute::Chat(ref id) = self.route {
            self.last_chat_route = Some(id.clone());
        }
        self.save_current_draft();
        self.mobile_drawer_open = false;
        self.reset_chat_files();
        self.route = route;
        self.close_popovers();
        tx.settle();
        tx.set_title(format!("{title} - Nako"));
        self.show_route_in_address();
    }

    pub fn open_desktops(&mut self, tx: &mut Tx) {
        self.open_page(ActiveRoute::Desktops, "Desktops", tx);
        self.refresh_desktops();
    }

    pub fn open_requests(&mut self, tx: &mut Tx) {
        if !self.owner() { return; }
        self.requests.history_open = false;
        self.requests.history_details.clear();
        self.open_page(ActiveRoute::Requests, "Requests", tx);
        self.refresh_requests();
    }

    pub fn refresh_requests(&mut self) {
        if self.owner() && !self.requests.sending && !self.demo_mode {
            self.requests.seq += 1;
            self.send_cmd(BackendCmd::LoadRequests { seq: self.requests.seq, count_only: self.route != ActiveRoute::Requests });
        }
    }

    pub fn request_conversation(&mut self, id: String) {
        self.requests.conversation_seq += 1;
        self.requests.lines = None;
        if self.requests.expanded.as_ref() == Some(&id) {
            self.requests.expanded = None;
        } else if self.owner() {
            self.requests.expanded = Some(id.clone());
            self.send_cmd(BackendCmd::RequestConversation { seq: self.requests.conversation_seq, id });
        }
    }

    fn swap_composer(&mut self, draft: &mut ComposerDraft) {
        let text = std::mem::replace(&mut draft.text, self.composer_text());
        self.set_composer_text(text);
        std::mem::swap(&mut self.attachments, &mut draft.attachments);
        std::mem::swap(&mut self.new_chat_model, &mut draft.model);
    }

    fn close_instruction(&mut self) {
        let Some(id) = self.requests.responding.take() else { return; };
        self.close_popovers();
        let mut draft = std::mem::take(&mut self.requests.chat);
        self.swap_composer(&mut draft);
        self.requests.drafts.insert(id, draft);
    }

    pub fn toggle_instruction(&mut self, id: &str, tx: &mut Tx) {
        if !self.owner() || self.requests.sending { return; }
        let closing = self.requests.responding.as_deref() == Some(id);
        self.save_current_draft();
        if !closing {
            let mut draft = self.requests.drafts.remove(id).unwrap_or_default();
            self.swap_composer(&mut draft);
            self.requests.chat = draft;
            self.requests.responding = Some(id.to_owned());
            tx.focus_when_shown(&self.composer_input_key(), false);
        }
    }

    pub fn open_docs(&mut self, tx: &mut Tx) {
        self.open_page(ActiveRoute::Docs, "Docs", tx);
        if !self.demo_mode && self.docs.list.is_none() && !self.docs.loading_list {
            self.docs.loading_list = true;
            self.send_cmd(BackendCmd::LoadDocsList);
        }
    }

    pub fn open_group(&mut self, group_id: &str, tx: &mut Tx) {
        let lead = self
            .sessions
            .iter()
            .filter_map(|row| row.group.as_ref())
            .find(|g| g.id == group_id)
            .or_else(|| self.group_overviews.get(group_id).map(|ov| &ov.group))
            .or_else(|| self.groups.iter().find(|g| g.id == group_id))
            .and_then(|g| g.lead_session.as_deref())
            .filter(|id| !id.is_empty())
            .map(str::to_owned);

        if let Some(session_id) = lead {
            self.open_session(session_id, tx);
        }
    }

    /// Opens the chat or page the address bar names, leaving the address as it is.
    pub fn open_address(&mut self, hash: &str, tx: &mut Tx) {
        if crate::links::parse_portal_target(hash, &self.origin_str()).is_some() {
            self.opening_address = true;
            self.open_link(hash, tx);
            self.opening_address = false;
        }
    }

    /// Opens the chat of a tapped notification, once signed in.
    #[cfg(target_os = "android")]
    pub fn open_notification(&mut self, url: &str, tx: &mut Tx) {
        if self.me.is_some() {
            self.open_address(url, tx);
        } else {
            self.start_link = Some(url.to_owned());
        }
    }

    #[cfg(target_os = "android")]
    pub fn set_on_screen(&mut self, on_screen: bool) {
        self.on_screen = on_screen;
        let session = match &self.route {
            ActiveRoute::Chat(id) => Some(id.clone()),
            _ => None,
        };
        self.send_cmd(BackendCmd::Watch {
            session,
            looking: on_screen,
        });
    }

    pub fn open_link(&mut self, url: &str, tx: &mut Tx) {
        let origin = self.origin_str();
        if let Some((path, name)) = crate::links::preview_link(url, &origin) {
            if !self.owner() {
                return;
            }
            if crate::model::is_video_path(&name) {
                self.play_video(LightboxItem { url: path, name }, Arc::default());
            } else {
                self.preview_chat_file(path, name);
            }
            return;
        }
        match crate::links::parse_portal_target(url, &origin) {
            Some(crate::links::PortalTarget::Requests | crate::links::PortalTarget::Docs { .. } | crate::links::PortalTarget::Group(_)) if !self.owner() => {}
            Some(crate::links::PortalTarget::Chat(id)) => self.open_session(id, tx),
            Some(crate::links::PortalTarget::Group(id)) => self.open_group(&id, tx),
            Some(crate::links::PortalTarget::NewChat) => self.open_new_chat(tx),
            Some(crate::links::PortalTarget::Settings(page)) => self.open_settings(page, tx),
            Some(crate::links::PortalTarget::Desktops) => self.open_desktops(tx),
            Some(crate::links::PortalTarget::Requests) => self.open_requests(tx),
            Some(crate::links::PortalTarget::Docs { id, tab }) => {
                self.open_docs(tx);
                if let Some(doc_id) = id {
                    self.docs.active_doc_id = Some(doc_id.clone());
                    if !self.demo_mode {
                        self.docs.loading_doc = true;
                        self.send_cmd(BackendCmd::LoadDocItem { id: doc_id, tab });
                    }
                }
            }
            None => {
                let _ = tx.open_url(url);
            }
        }
    }

    fn reload_usage(&mut self) {
        self.settings.usage_generation += 1;
        self.settings.usage = None;
        self.settings.usage_error = None;
        self.settings.usage_resetting = None;
        self.settings.feedback.retain(|key, _| !matches!(key, Setting::Reset(..)));
        if self.route == ActiveRoute::Settings(SettingsPage::Usage) {
            self.load_settings_page(SettingsPage::Usage, false);
        }
    }

    pub fn redeem_usage_reset(&mut self, provider: String, account: String, grant: String) {
        let key = Setting::Reset(provider.clone(), account.clone());
        self.settings.feedback.remove(&key);
        self.settings.usage_resetting = Some(key);
        self.send_cmd(BackendCmd::RedeemUsageReset {
            generation: self.settings.usage_generation,
            provider,
            account,
            grant,
        });
    }

    fn usage_provider_mut(&mut self, provider: &str) -> Option<&mut UsageProvider> {
        self.settings
            .usage
            .as_mut()?
            .providers
            .iter_mut()
            .find(|p| p.provider == provider)
    }

    fn load_usage_providers(&mut self, mut usage: UsageData) {
        // Older portals ignore the selector and already return full accounts.
        for row in usage.providers.iter_mut().filter(|p| p.accounts.is_empty()) {
            if let Some(prev) = self.usage_provider_mut(&row.provider) {
                row.accounts = std::mem::take(&mut prev.accounts);
            }
            self.send_cmd(BackendCmd::LoadUsage {
                generation: self.settings.usage_generation,
                provider: Some(row.provider.clone()),
            });
        }
        self.settings.usage = Some(usage);
    }

    fn update_usage_provider(&mut self, provider: &str, result: Result<UsageData, (u16, String)>) {
        let Some(row) = self.usage_provider_mut(provider) else {
            return;
        };
        let note = match result {
            Ok(usage) => {
                if let Some(loaded) = usage.providers.into_iter().find(|p| p.provider == provider)
                    && !loaded.accounts.is_empty()
                {
                    *row = loaded;
                    return;
                }
                "No usage limits reported.".to_owned()
            }
            Err((_, error)) => error,
        };
        row.accounts = vec![UsageAccount {
            label: String::new(),
            windows: Vec::new(),
            note: Some(note),
            credits: None,
            resets: None,
        }];
    }

    pub fn load_settings_page(&mut self, page: SettingsPage, manual: bool) {
        if manual {
            self.settings.page_error = None;
        }
        match page {
            SettingsPage::General => {
                self.settings.editing_server = false;
                let name = self
                    .me
                    .as_ref()
                    .and_then(|m| m.name.clone())
                    .unwrap_or_default();
                self.settings.name_input = TextEdit::new(name);
            }
            SettingsPage::Notifications => {}
            SettingsPage::Account => self.send_cmd(BackendCmd::LoadPasskeys),
            SettingsPage::Connections => {
                self.load_services();
                self.load_connections();
            }
            SettingsPage::Users => self.request_access(crate::access::AccessRequest::Users),
            SettingsPage::Models => {
                self.send_cmd(BackendCmd::LoadDefaultModel {
                    force_refresh: manual,
                });
                self.send_cmd(BackendCmd::RefreshModelPicks);
                if self.owner() {
                    self.send_cmd(BackendCmd::LoadSlackJudge);
                    self.send_cmd(BackendCmd::LoadVoice);
                    self.send_cmd(BackendCmd::LoadDictation {
                        include_models: true,
                    });
                }
            }
            SettingsPage::Errors => {
                self.settings.errors_loading = true;
                self.send_cmd(BackendCmd::LoadErrors {
                    before: None,
                    shell: self.settings.errors_shell,
                });
            }
            SettingsPage::Performance => {
                self.settings.timeline = None;
                self.load_timings(None);
            }
            SettingsPage::Usage => {
                if self.settings.usage_resetting.is_none() {
                    self.settings.usage_generation += 1;
                    self.settings.usage_error = None;
                    if !self.owner() && !manual {
                        self.settings.usage = None;
                    }
                    self.send_cmd(BackendCmd::LoadUsage {
                        generation: self.settings.usage_generation,
                        provider: None,
                    });
                }
            }
            SettingsPage::Logs => self.trigger_gateway_log_load(None),
            SettingsPage::Providers => {
                self.send_cmd(BackendCmd::LoadProviders);
            }
            SettingsPage::Secrets => {
                self.send_cmd(BackendCmd::LoadSecrets);
            }
            SettingsPage::Mcp => {
                self.send_cmd(BackendCmd::LoadMcp);
                if self.settings.mcp_catalog.is_empty() {
                    self.send_cmd(BackendCmd::LoadMcpCatalog);
                }
            }
            SettingsPage::Modules => {
                self.load_modules();
            }
            SettingsPage::Environments => {
                self.send_cmd(BackendCmd::LoadEnvironments);
            }
        }
    }

    pub fn trigger_gateway_log_load(&mut self, before: Option<f64>) {
        self.settings.log_loading = true;
        self.settings.log_generation += 1;
        if before.is_none() {
            self.settings.log_before = None;
            self.settings.log_rows.clear();
            self.settings.log_selected_key = None;
        }
        self.send_cmd(BackendCmd::LoadGatewayLog {
            generation: self.settings.log_generation,
            platform: (!self.settings.log_platform.is_empty())
                .then(|| self.settings.log_platform.clone()),
            kind: (!self.settings.log_kind.is_empty()).then(|| self.settings.log_kind.clone()),
            text: Some(self.settings.log_text.text.clone()),
            to_nako: self.settings.log_to_nako,
            before,
        });
    }

    pub(crate) fn composer_input_key(&self) -> String {
        match &self.requests.responding {
            Some(id) => format!("instruction-{id}-input"),
            None => "composer-input".to_owned(),
        }
    }

    pub(crate) fn composer_target(&self) -> Option<ComposerTarget> {
        if self.route == ActiveRoute::Requests {
            return self.requests.responding.clone().map(ComposerTarget::Request);
        }
        self.current_draft_key().map(ComposerTarget::Chat)
    }

    fn current_draft_key(&self) -> Option<String> {
        if self.route == ActiveRoute::Requests { return None; }
        if self.group_dock.stage == GroupDockStage::Chat
            && let Some(ref mini_id) = self.group_dock.mini_id
        {
            return Some(mini_id.clone());
        }
        match &self.route {
            ActiveRoute::NewChat => Some("new".to_owned()),
            ActiveRoute::Chat(id) => Some(id.clone()),
            ActiveRoute::Settings(_) | ActiveRoute::Desktops | ActiveRoute::Requests | ActiveRoute::Docs => None,
        }
    }

    pub fn current_session_id(&self) -> Option<&str> {
        match &self.route {
            ActiveRoute::Chat(id) => Some(id.as_str()),
            _ => None,
        }
    }

    pub fn current_session_group(&self) -> Option<&ChatGroup> {
        let sid = self.current_session_id()?;
        self.sessions
            .iter()
            .find(|r| r.id == sid)
            .and_then(|r| r.group.as_ref())
    }

    fn group_sync_signature(&self, group_id: &str) -> String {
        self.sessions
            .iter()
            .filter(|s| s.group.as_ref().is_some_and(|g| g.id == group_id))
            .map(|s| {
                format!(
                    "{}:{}:{}:{}:{}:{}",
                    s.id,
                    s.status.map_or("", |v| v.as_str()),
                    s.group_status.map_or("", |v| v.as_str()),
                    if s.finished { 1 } else { 0 },
                    s.title,
                    s.group
                        .as_ref()
                        .and_then(|g| g.lead_session.as_deref())
                        .unwrap_or(""),
                )
            })
            .collect::<Vec<_>>()
            .join("|")
    }

    pub fn ensure_group_overview(&mut self, force: bool) {
        if self.demo_mode {
            return;
        }
        let Some(group_id) = self.current_session_group().map(|g| g.id.clone()) else {
            return;
        };
        let sig = self.group_sync_signature(&group_id);
        let changed = self
            .group_overview_sync
            .get(&group_id)
            .is_none_or(|prev| prev != &sig);
        if force || changed || !self.group_overviews.contains_key(&group_id) {
            self.group_overview_sync.insert(group_id.clone(), sig);
            self.send_cmd(BackendCmd::LoadGroupOverview { group: group_id });
        }
    }

    pub fn set_group_lead(&mut self, group_id: String, lead_session: Option<String>) {
        self.close_popovers();
        for row in &mut self.sessions {
            if let Some(ref mut g) = row.group
                && g.id == group_id
            {
                g.lead_session = lead_session.clone();
            }
        }
        for g in &mut self.groups {
            if g.id == group_id {
                g.lead_session = lead_session.clone();
            }
        }
        if let Some(ov) = self.group_overviews.get_mut(&group_id) {
            ov.lead_session = lead_session.clone();
            ov.group.lead_session = lead_session.clone();
        }
        if !self.demo_mode {
            self.send_cmd(BackendCmd::UpdateGroup {
                group: group_id,
                body: UpdateGroup {
                    lead_session: Some(lead_session),
                    ..Default::default()
                },
            });
        }
    }

    pub fn toggle_group_dock_list(&mut self, tx: &mut Tx) {
        self.group_dock.stage = if self.group_dock.stage == GroupDockStage::List {
            GroupDockStage::Addon
        } else {
            GroupDockStage::List
        };
        tx.follow_edge();
        if self.group_dock.stage == GroupDockStage::List {
            self.ensure_group_overview(true);
        }
    }

    pub fn open_mini_thread(&mut self, session_id: String, tx: &mut Tx) {
        self.save_current_draft();
        self.group_dock.mini_id = Some(session_id.clone());
        self.group_dock.stage = GroupDockStage::Chat;
        self.restore_draft(&session_id);
        tx.follow_edge();
        if !self.demo_mode {
            let since = self
                .mini_threads
                .get(&session_id)
                .and_then(|c| c.refresh_from);
            self.send_cmd(BackendCmd::LoadMiniThread {
                session: session_id,
                since,
            });
        }
    }

    pub fn close_mini_to_list(&mut self, tx: &mut Tx) {
        self.save_current_draft();
        self.group_dock.stage = GroupDockStage::List;
        self.group_dock.mini_id = None;
        if let Some(key) = self.current_draft_key() {
            self.restore_draft(&key);
        }
        tx.follow_edge();
    }

    pub fn collapse_group_dock(&mut self, tx: &mut Tx) {
        self.save_current_draft();
        self.group_dock.stage = GroupDockStage::Addon;
        self.group_dock.mini_id = None;
        if let Some(key) = self.current_draft_key() {
            self.restore_draft(&key);
        }
        tx.follow_edge();
    }

    pub fn step_back_group_dock(&mut self, tx: &mut Tx) -> bool {
        match self.group_dock.stage {
            GroupDockStage::Chat => {
                self.close_mini_to_list(tx);
                true
            }
            GroupDockStage::List => {
                self.collapse_group_dock(tx);
                true
            }
            GroupDockStage::Addon => false,
        }
    }

    pub fn preview_archive_idle(&mut self, group_id: String) {
        if self.group_dock.archive_busy || self.demo_mode {
            return;
        }
        self.group_dock.archive_busy = true;
        self.send_cmd(BackendCmd::ArchiveIdleInGroup {
            group: group_id,
            dry_run: true,
        });
    }

    pub fn confirm_archive_idle(&mut self, group_id: String) {
        if self.group_dock.archive_busy || self.demo_mode {
            return;
        }
        self.group_dock.archive_busy = true;
        self.send_cmd(BackendCmd::ArchiveIdleInGroup {
            group: group_id,
            dry_run: false,
        });
    }

    // The editable label is for display only. Keep the original token on the wire and in drafts.
    pub fn composer_text(&self) -> String {
        let mut text = String::with_capacity(self.composer.text.len());
        let mut start = 0;
        for (range, token) in self.composer.pills() {
            text.push_str(&self.composer.text[start..range.start]);
            text.push_str(token);
            start = range.end;
        }
        text.push_str(&self.composer.text[start..]);
        text
    }

    pub fn resolve_mentions(&mut self) {
        let edit = &mut self.composer;
        // Don't immediately convert a token again when the user undoes its conversion.
        if !nako_rune_ui::TextArea::<Self>::supports_pills()
            || edit.is_composing()
            || edit.history_len().1 != 0
        {
            return;
        }
        let mut mentions = Vec::new();
        crate::links::for_each_mention(&edit.text, |range, group, id| {
            if edit.pills().any(|(p, _)| range.start < p.end && p.start < range.end) {
                return;
            }
            let label = if group {
                self.groups.iter().find(|g| g.id == id).map(|g| &g.name)
            } else {
                self.sessions.iter().find(|r| r.id == id).map(|r| &r.title)
            };
            if let Some(label) = label.map(|s| s.trim()).filter(|s| !s.is_empty()) {
                mentions.push((range, label));
            }
        });
        if mentions.is_empty() {
            return;
        }
        edit.undo_group(|edit| {
            let (mut anchor, mut focus) = (edit.anchor, edit.focus);
            for (range, label) in mentions.into_iter().rev() {
                let token = edit.text[range.clone()].to_owned();
                edit.replace_with_pill(range.clone(), token, label);
                for pos in [&mut anchor, &mut focus] {
                    if *pos > range.start {
                        *pos = edit.focus + pos.saturating_sub(range.end);
                    }
                }
            }
            edit.set_selection(anchor, focus);
        });
    }

    fn save_current_draft(&mut self) {
        if self.dictation_is_capturing() {
            self.cancel_dictation();
        }
        if let Some(pending) = &mut self.dictation.pending {
            pending.send = None;
        }
        if self.route == ActiveRoute::Requests {
            self.close_instruction();
            return;
        }
        if !self.owner() {
            self.attachments.clear();
        }
        let Some(key) = self.current_draft_key() else {
            return;
        };
        let text = self.composer_text();
        if text.is_empty() {
            self.drafts.remove(&key);
        } else {
            self.drafts.insert(key, text);
        }
    }

    /// Writes every unsent draft, the one being typed included, where a restart finds it.
    pub fn store_drafts(&self) {
        if self.demo_mode {
            return;
        }
        let mut drafts = self.drafts.clone();
        if let Some(key) = self.current_draft_key() {
            let text = self.composer_text();
            if text.is_empty() {
                drafts.remove(&key);
            } else {
                drafts.insert(key, text);
            }
        }
        crate::config::save_drafts(&drafts);
    }

    /// Reopens the live socket; the portal answers with whether Nako is online right now.
    pub fn relink(&self) {
        self.send_cmd(BackendCmd::Relink);
    }

    fn restore_draft(&mut self, key: &str) {
        let text = self.drafts.get(key).cloned().unwrap_or_default();
        self.set_composer_text(text);
    }

    fn set_composer_text(&mut self, text: String) {
        self.composer = TextEdit::new(text);
        self.resolve_mentions();
        self.composer.clear_history();
        self.composer_menu_idx = 0;
    }

    fn load_member_chat_model(&mut self) {
        if !self.owner()
            && let ActiveRoute::Chat(id) = &self.route
        {
            // A cached chat can have an override unavailable in the new catalog.
            self.session_models.remove(id);
            self.send_cmd(BackendCmd::LoadSessionModel(id.clone()));
        }
    }

    pub fn needs_model(&self) -> bool {
        if self.owner() {
            return false;
        }
        if let ActiveRoute::Chat(id) = &self.route {
            return self
                .session_models
                .get(id)
                .is_none_or(|m| m.model.is_empty());
        }
        let Some(default) = &self.default_model else {
            return true;
        };
        if self.route == ActiveRoute::NewChat
            && let Some(pick) = &self.new_chat_model
        {
            // Never silently send a draft on the default when its explicit choice disappears.
            return !default.providers.iter().flatten().any(|p| {
                pick.provider.as_ref() == Some(&p.provider)
                    && pick
                        .model
                        .as_ref()
                        .is_some_and(|model| p.models.contains(model))
            });
        }
        default.model.is_empty()
    }

    pub fn needs_provider(&self) -> bool {
        self.needs_model()
            && self
                .default_model
                .as_ref()
                .is_some_and(|m| m.providers.iter().flatten().all(|p| p.models.is_empty()))
    }

    pub fn active_model_choice(&self) -> Option<ModelChoice> {
        match &self.route {
            ActiveRoute::Chat(id) if !self.owner() => self.session_models.get(id).cloned(),
            ActiveRoute::Chat(id) => self
                .session_models
                .get(id)
                .cloned()
                .or_else(|| self.default_model.clone()),
            ActiveRoute::NewChat | ActiveRoute::Requests => {
                let mut base = self.default_model.clone()?;
                if let Some(ref pick) = self.new_chat_model {
                    if let Some(ref p) = pick.provider {
                        base.provider = p.clone();
                    }
                    if let Some(ref m) = pick.model {
                        base.model = m.clone();
                    }
                    if let Some(ref e) = pick.effort {
                        base.effort = Some(e.clone());
                    }
                    if let Some(ref sp) = pick.speed {
                        base.speed = Some(sp.clone());
                    }
                    base.preset_id = pick.preset_id.clone();
                    base.overridden = Some(true);
                }
                Some(base)
            }
            ActiveRoute::Settings(_) | ActiveRoute::Desktops | ActiveRoute::Docs => self.default_model.clone(),
        }
    }

    pub fn active_preset(&self) -> Option<&ModelPreset> {
        if self.needs_model() {
            return None;
        }
        let mc = self.active_model_choice()?;
        let pid = mc.preset_id.as_deref()?;
        self.model_picks.presets.iter().find(|p| p.id == pid)
    }

    pub fn active_model_label(&self) -> String {
        if self.needs_model() {
            return "Choose model".to_owned();
        }
        if let Some(preset) = self.active_preset() {
            return if preset.icon.is_empty() {
                preset.name.clone()
            } else {
                format!("{} {}", preset.icon, preset.name)
            };
        }
        self.active_model_choice()
            .map(|c| {
                if c.model.is_empty() {
                    "automatic".to_owned()
                } else {
                    short_model_name(&c.model)
                }
            })
            .unwrap_or_else(|| "Model".to_owned())
    }

    pub fn pick_preset(&mut self, preset: &ModelPreset) {
        let pick = ModelSelection {
            preset_id: Some(preset.id.clone()),
            provider: Some(preset.pick.provider.clone()),
            model: Some(preset.pick.model.clone()),
            effort: Some(preset.pick.effort.clone()),
            speed: Some(preset.pick.speed.clone()),
            reset: None,
            confirm: None,
        };
        self.apply_chat_model_pick(pick);
    }

    pub fn reset_chat_model(&mut self) {
        self.close_popovers();
        match &self.route {
            ActiveRoute::Chat(id) => {
                self.send_cmd(BackendCmd::SetSessionModel {
                    session: id.clone(),
                    pick: ModelSelection {
                        reset: Some(true),
                        ..Default::default()
                    },
                });
            }
            ActiveRoute::NewChat | ActiveRoute::Requests => {
                self.new_chat_model = None;
            }
            _ => {}
        }
    }

    pub fn apply_chat_model_pick(&mut self, pick: ModelSelection) {
        self.close_popovers();
        match &self.route {
            ActiveRoute::Chat(id) => {
                if self.demo_mode {
                    if let Some(mc) = self
                        .session_models
                        .get_mut(id)
                        .or(self.default_model.as_mut())
                    {
                        if let Some(ref p) = pick.provider {
                            mc.provider = p.clone();
                        }
                        if let Some(ref m) = pick.model {
                            mc.model = m.clone();
                        }
                        if let Some(ref e) = pick.effort {
                            mc.effort = Some(e.clone());
                        }
                        if let Some(ref s) = pick.speed {
                            mc.speed = Some(s.clone());
                        }
                        mc.preset_id = pick.preset_id.clone();
                        mc.overridden = Some(true);
                    }
                } else {
                    self.send_cmd(BackendCmd::SetSessionModel {
                        session: id.clone(),
                        pick,
                    });
                }
            }
            ActiveRoute::NewChat | ActiveRoute::Requests => {
                self.new_chat_model = Some(pick);
            }
            _ => {}
        }
    }

    pub fn confirm_model_switch(&mut self) {
        if let ActiveModal::ModelConfirm(mut conf) = std::mem::take(&mut self.modal) {
            conf.pick.confirm = Some(conf.confirmation);
            self.send_cmd(BackendCmd::SetSessionModel {
                session: conf.session_id,
                pick: conf.pick,
            });
        }
    }

    fn load_modules(&self) {
        if self.owner() {
            self.send_cmd(BackendCmd::LoadModules);
        }
    }

    pub fn desktops_enabled(&self) -> bool {
        self.owner() && self.settings.modules.as_ref().is_some_and(|modules| {
            modules.iter().any(|m| m.name == "desktops" && m.enabled)
        })
    }

    fn desktops_visible(&self, tx: &Tx) -> bool {
        self.screen == Screen::Main
            && self.owner()
            && match &self.route {
                ActiveRoute::Desktops => self.desktops.session.is_none(),
                ActiveRoute::Chat(id) => self.desktops.session.as_ref() == Some(id),
                _ => false,
            }
            && tx.window_visible()
            && self.connected
            && self.running_server_update.is_none()
            && !matches!(self.app_update, AppUpdateState::Installing { .. })
            && self.desktops_enabled()
    }

    pub fn refresh_desktops(&mut self) {
        self.machines.refresh_at = 0.0;
        if !self.demo_mode && !self.desktops_enabled() {
            self.load_modules();
        }
        self.desktops.error = None;
        self.desktops.load_error = None;
        self.desktops.refresh_at = 0.0;
    }

    pub fn hide_desktops(&mut self) {
        if matches!(self.modal, ActiveModal::DesktopViewer) {
            self.close_modal();
        }
        self.desktops.position = None;
        if self.desktops.loading || self.desktops.loaded || self.desktops.refresh_at > 0.0 {
            self.desktops.generation += 1;
            self.desktops.loading = false;
            self.desktops.loaded = false;
            self.desktops.rows.clear();
            self.desktops.active = None;
            self.desktops.decoding = None;
            self.desktops.minimized = false;
            self.desktops.previews.clear();
            self.desktops.load_error = None;
            self.desktops.refresh_at = 0.0;
        }
    }

    pub fn poll_desktops(&mut self, tx: &mut Tx) {
        if self.demo_mode {
            return;
        }
        let session = match &self.route {
            ActiveRoute::Chat(id) => Some(id),
            _ => None,
        };
        if self.desktops.session.as_ref() != session {
            let session = session.cloned();
            self.hide_desktops();
            self.desktops.session = session;
            self.desktops.error = None;
        }
        if let Some(id) = self.desktops.viewer.as_ref().and_then(|v| v.machine.as_deref()) {
            // A personal stream has its own lease, independent of the hosted module.
            if !matches!(self.modal, ActiveModal::DesktopViewer) {
                self.disconnect_viewer();
            } else if self.screen == Screen::Main
                && self.route == ActiveRoute::Desktops
                && tx.window_visible()
                && self.can_view_machine(id)
                && self.running_server_update.is_none()
                && !matches!(self.app_update, AppUpdateState::Installing { .. })
            {
                self.poll_viewer(tx);
            } else {
                self.close_modal();
            }
        } else if !self.desktops_visible(tx) {
            self.hide_desktops();
        } else if matches!(self.modal, ActiveModal::DesktopViewer) {
            self.poll_viewer(tx);
        } else if !self.desktops.loading && self.desktops.busy.is_empty()
            && tx.clock() >= self.desktops.refresh_at
        {
            self.desktops.loading = true;
            self.send_cmd(BackendCmd::LoadDesktops {
                generation: self.desktops.generation,
                session: self.desktops.session.clone(),
                preview: self.desktop_preview_visible(),
            });
        }
    }

    fn chat_running(&self) -> bool {
        self.current
            .as_ref()
            .is_some_and(|c| c.running && self.desktops.session.as_ref() == Some(&c.session))
    }

    /// A stop and restart is a new run, so a dismissal ends with the run it was made on.
    fn desktop_run(&self) -> Option<String> {
        let name = self.desktops.active.as_ref()?;
        let desk = self.desktops.rows.iter().find(|d| &d.name == name)?;
        Some(format!("{name} {} {}", desk.instance.as_deref()?, desk.since?))
    }

    pub fn desktop_dismissed(&self) -> bool {
        let dismissed = self.desktops.session.as_ref().and_then(|id| self.config.dismissed_desktops.get(id));
        dismissed.is_some() && dismissed == self.desktop_run().as_ref()
    }

    pub fn set_desktop_dismissed(&mut self, dismissed: bool, tx: &mut Tx) {
        let Some(session) = self.desktops.session.clone() else { return };
        match self.desktop_run().filter(|_| dismissed) {
            Some(run) => self.config.dismissed_desktops.insert(session, run),
            None => self.config.dismissed_desktops.remove(&session),
        };
        if !self.demo_mode {
            self.config.save();
        }
        self.update_desktop_preview(tx);
    }

    fn desktop_preview_visible(&self) -> bool {
        !self.desktops.minimized
            && !self.desktop_dismissed()
            && !self.mobile_drawer_open
            && matches!(self.modal, ActiveModal::None)
    }

    pub fn update_desktop_preview(&mut self, tx: &mut Tx) {
        if self.desktops.loading {
            self.desktops.generation += 1;
            self.desktops.loading = false;
        }
        self.desktops.refresh_at = 0.0;
        tx.request_poll();
    }

    fn refresh_chat_desktops(&mut self, tx: &mut Tx) {
        if self.desktops.session.is_some() {
            self.update_desktop_preview(tx);
        }
    }

    pub fn finish_desktop_frame(&mut self) -> bool {
        let Some(frame) = self.desktops.decoding.take_if(|frame| frame.is_ready()) else {
            return false;
        };
        if let Some(name) = &self.desktops.active
            && frame.error().is_none()
        {
            self.desktops.previews.insert(name.clone(), frame);
            return true;
        }
        false
    }

    fn set_desktops(&mut self, mut rows: Vec<DesktopInfo>) {
        use base64::Engine;
        self.desktops.load_error = None;
        let mut previews: HashMap<_, _> = rows
            .iter_mut()
            .filter_map(|desktop| {
                let data = desktop.preview.take()?;
                let jpeg = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .ok()?;
                Some((desktop.name.clone(), self.image_cache.load(jpeg)))
            })
            .collect();
        // Keep the last frame on screen until its replacement is ready.
        if let Some(name) = &self.desktops.active
            && let Some(image) = previews.remove(name)
        {
            self.desktops.decoding = Some(image);
            self.finish_desktop_frame();
        } else {
            self.desktops.decoding = None;
            self.desktops.previews = previews;
        }
        self.desktops.rows = rows;
        self.desktops.loaded = true;
    }

    fn desktop_action(&mut self, name: String, action: DesktopAction) {
        if self.desktops_enabled() && self.desktops.busy.insert(name.clone()) {
            self.desktops.error = None;
            self.desktops.generation += 1;
            self.desktops.loading = false;
            self.send_cmd(BackendCmd::DesktopAction {
                name,
                action,
            });
        }
    }

    pub fn open_create_desktop(&mut self) {
        self.desktops.new_desktop_name = TextEdit::default();
        self.desktops.new_desktop_error = None;
        self.modal = ActiveModal::CreateDesktop;
    }

    pub fn submit_create_desktop(&mut self) {
        let name = self
            .desktops
            .new_desktop_name
            .text
            .trim()
            .to_ascii_lowercase();
        if !valid_desktop_name(&name) {
            self.desktops.new_desktop_error =
                Some("Use lowercase letters, numbers, and dashes.".to_owned());
            return;
        }
        if self.desktops.busy.contains(&name) || self.desktops.rows.iter().any(|d| d.name == name) {
            self.desktops.new_desktop_error = Some(format!("Desktop \"{name}\" already exists."));
            return;
        }
        self.desktops.new_desktop_error = None;
        self.modal = ActiveModal::None;
        self.desktops.loaded = true;
        self.desktops.rows.push(DesktopInfo {
            name: name.clone(),
            state: if self.demo_mode { DesktopState::Running } else { DesktopState::Starting },
            since: None,
            viewer: String::new(),
            cdp: String::new(),
            owner: None,
            instance: None,
            owner_chat: None,
            task: None,
            stack: None,
            preview: None,
        });
        self.desktops.rows.sort_by(|a, b| a.name.cmp(&b.name));
        if !self.demo_mode {
            self.desktop_action(name, DesktopAction::Create);
        }
    }

    pub fn start_desktop(&mut self, name: String) {
        if self.demo_mode {
            if let Some(d) = self.desktops.rows.iter_mut().find(|d| d.name == name) {
                d.state = DesktopState::Running;
                d.since = Some(chrono::Utc::now().timestamp() as f64);
            }
            return;
        }
        self.desktop_action(name, DesktopAction::Start);
    }

    pub fn open_confirm_purge_desktop(&mut self, name: String) {
        self.modal = ActiveModal::ConfirmPurgeDesktop { name };
    }

    pub fn stop_desktop(&mut self, name: String) {
        if self.demo_mode {
            if let Some(d) = self.desktops.rows.iter_mut().find(|d| d.name == name) {
                d.state = DesktopState::Stopped;
                d.since = None;
            }
            return;
        }
        self.desktop_action(name, DesktopAction::Stop);
    }

    pub fn confirm_purge_desktop(&mut self) {
        if let ActiveModal::ConfirmPurgeDesktop { name } = std::mem::take(&mut self.modal) {
            if self.demo_mode {
                self.desktops.rows.retain(|d| d.name != name);
            } else {
                self.desktop_action(name, DesktopAction::Purge);
            }
        }
    }
    pub fn send_composer(&mut self, tx: &mut Tx) {
        if !self.connected && !self.demo_mode {
            // "Offline" may be stale: ask again so the next press can send.
            self.relink();
            return;
        }
        let request = if self.route == ActiveRoute::Requests {
            if !self.owner() || self.requests.sending { return; }
            let Some(id) = self.requests.responding.clone() else { return; };
            Some(id)
        } else {
            if self.current.as_ref().is_some_and(OpenSession::is_read_only) { return; }
            None
        };
        match self.dictation.phase {
            DictationPhase::Recording => {
                self.finish_dictation(true, tx);
                return;
            }
            DictationPhase::Starting | DictationPhase::Transcribing => return,
            DictationPhase::Idle => {}
        }
        let text = self.composer_text();
        if text.trim().is_empty() && self.attachments.is_empty() {
            return;
        }
        if self.needs_model() {
            if self.needs_provider() {
                self.open_settings(SettingsPage::Providers, tx);
            } else {
                self.popover = ActivePopover::ModelPicker;
            }
            return;
        }
        let attachments = if request.is_some() {
            self.attachments.clone()
        } else {
            std::mem::take(&mut self.attachments)
        };
        let files = attachments.into_iter()
            .map(|a| {
                if let Some(bytes) = a.bytes {
                    UploadFile::Bytes {
                        name: a.name,
                        bytes,
                    }
                } else if let Some(handle) = a.handle {
                    UploadFile::Handle(handle)
                } else {
                    UploadFile::Path(a.path)
                }
            })
            .collect();
        if let Some(id) = request {
            self.requests.seq += 1;
            self.requests.sending = true;
            self.requests.error = None;
            self.send_cmd(BackendCmd::InstructOwnerRequest {
                seq: self.requests.seq, id, files,
                body: contracts::CreateMessage { text, model: self.new_chat_model.clone() },
            });
            return;
        }
        let text = text.trim().to_owned();
        self.composer = TextEdit::default();
        self.composer_menu_idx = 0;
        if let Some(key) = self.current_draft_key() {
            self.drafts.remove(&key);
        }
        self.store_drafts();
        self.banner_error = None;

        if self.group_dock.stage == GroupDockStage::Chat
            && let Some(mini_id) = self.group_dock.mini_id.clone()
            && let Some(group_id) = self.current_session_group().map(|g| g.id.clone())
        {
            let entry = self.mini_threads.entry(mini_id.clone()).or_default();
            entry.loaded = true;
            entry.messages.push(HistoryMessage::User {
                text: text.clone(),
                row_id: None,
                timestamp: Some(chrono::Utc::now().timestamp() as f64),
                images: None,
                steered: Some(entry.running),
                sender: None,
                origin: None,
            });
            entry.running = true;
            if !self.demo_mode {
                self.send_cmd(BackendCmd::SendMiniMessage {
                    session: mini_id,
                    group: group_id,
                    text,
                    files,
                });
            }
            tx.scroll_to_bottom("group-mini-scroll");
            return;
        }

        if self.owner()
            && let ActiveRoute::Chat(ref session_id) = self.route
            && files.is_empty()
            && self.is_slash_command(&text)
        {
            self.send_cmd(BackendCmd::RunCommand {
                session: session_id.clone(),
                text,
            });
            return;
        }

        self.send_chat_message(text, files, tx);
    }

    pub fn ask_for_setup(&mut self, tx: &mut Tx) {
        let ActiveModal::ModuleSetup { prompt, .. } = &self.modal else { return };
        let prompt = prompt.clone();
        self.modal = ActiveModal::None;
        self.open_new_chat(tx);
        // Only the displayed prompt belongs in this chat, never a pending draft or attachment.
        self.send_chat_message(prompt, Vec::new(), tx);
    }

    fn send_chat_message(&mut self, text: String, files: Vec<UploadFile>, tx: &mut Tx) {
        let client_id = format!(
            "rune-{}-{}",
            chrono::Utc::now().timestamp_millis(),
            self.next_client_id
        );
        self.next_client_id += 1;

        match self.route.clone() {
            ActiveRoute::NewChat => {
                let model = self.new_chat_model.take();
                if self.demo_mode {
                    let id = format!("demo-{}", self.sessions.len() + 1);
                    let title: String = text.chars().take(42).collect();
                    self.sessions.insert(
                        0,
                        SessionRow {
                            id: id.clone(),
                            title: title.clone(),
                            started_at: chrono::Utc::now().timestamp() as f64,
                            status: Some(ChatStatus::Working),
                            ..Default::default()
                        },
                    );
                    self.current = Some(OpenSession {
                        session: id.clone(),
                        title,
                        messages: vec![HistoryMessage::User {
                            text,
                            row_id: Some(1),
                            timestamp: Some(chrono::Utc::now().timestamp() as f64),
                            images: None,
                            steered: None,
                            sender: None,
                            origin: None,
                        }],
                        running: true,
                        ..Default::default()
                    });
                    self.route = ActiveRoute::Chat(id);
                } else {
                    self.loading_session = true;
                    self.send_cmd(BackendCmd::SendMessage {
                        session: None,
                        text,
                        files,
                        model,
                        client_id,
                    });
                }
            }
            ActiveRoute::Chat(session_id) => {
                let now = chrono::Utc::now().timestamp() as f64;
                if self.demo_mode {
                    if let Some(ref mut cur) = self.current
                        && cur.session == session_id
                    {
                        if cur.running {
                            upsert_queued(
                                &mut cur.queued,
                                QueuedMessage {
                                    id: client_id,
                                    text,
                                    timestamp: now,
                                    images: None,
                                },
                            );
                        } else {
                            cur.messages.push(HistoryMessage::User {
                                text,
                                row_id: None,
                                timestamp: Some(now),
                                images: None,
                                steered: None,
                                sender: None,
                                origin: None,
                            });
                            cur.running = true;
                        }
                    }
                } else {
                    let images: Vec<String> = files
                        .iter()
                        .enumerate()
                        .map(|(i, file)| sent_image_url(&client_id, i, &file.name()))
                        .filter(|url| is_image_path(url))
                        .collect();
                    if !images.is_empty() {
                        self.sent_images.insert(client_id.clone(), images);
                    }
                    self.outbox.push(OutboxItem {
                        id: client_id.clone(),
                        session: session_id.clone(),
                        text: text.clone(),
                        timestamp: now,
                        delivery: OutboxDelivery::Sending,
                        row_id: None,
                    });
                    self.send_cmd(BackendCmd::SendMessage {
                        session: Some(session_id),
                        text,
                        files,
                        model: None,
                        client_id,
                    });
                }
                tx.scroll_to_bottom("chat-scroll");
            }
            ActiveRoute::Settings(_) | ActiveRoute::Desktops | ActiveRoute::Requests | ActiveRoute::Docs => {}
        }
    }

    pub fn is_slash_command(&self, text: &str) -> bool {
        let Some(rest) = text.strip_prefix('/') else {
            return false;
        };
        let cmd = rest.split_whitespace().next().unwrap_or("");
        !cmd.is_empty() && self.commands.iter().any(|c| c.name == cmd && !c.skill)
    }

    pub fn stop_turn(&mut self) {
        if self.group_dock.stage == GroupDockStage::Chat
            && let Some(ref mini_id) = self.group_dock.mini_id
        {
            self.send_cmd(BackendCmd::StopTurn {
                session: mini_id.clone(),
            });
            return;
        }
        if let ActiveRoute::Chat(ref id) = self.route {
            self.send_cmd(BackendCmd::StopTurn {
                session: id.clone(),
            });
        }
    }

    fn attachment_preview_file(&self, path: &Path, name: &str) -> Option<Image> {
        is_image_path(name).then(|| self.image_cache.file_scaled(path, ATTACHMENT_THUMB_PT, 2.0))
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn attachment_snippet(path: &Path, name: &str) -> Option<String> {
        use std::io::Read;
        if !crate::model::is_text_path(name) {
            return None;
        }
        let mut buf = vec![0u8; 2048];
        let n = std::fs::File::open(path).ok()?.read(&mut buf).ok()?;
        let text = String::from_utf8_lossy(&buf[..n]);
        let lines: Vec<&str> = text.lines().take(14).collect();
        Some(lines.join("\n")).filter(|t| !t.trim().is_empty())
    }

    #[cfg(target_arch = "wasm32")]
    fn attachment_snippet(_path: &Path, _name: &str) -> Option<String> {
        None
    }

    pub fn can_attach(&self) -> bool {
        if self.owner() {
            return true;
        }
        if let ActiveRoute::Chat(id) = &self.route
            && self.current.as_ref().is_none_or(|cur| &cur.session != id || cur.is_private_google_chat())
        {
            return false;
        }
        self.me.as_ref().is_some_and(|me| me.signed_in && me.attachments == Some(true))
    }

    pub fn add_attachments(&mut self, paths: &[PathBuf]) {
        if !self.can_attach() {
            return;
        }
        for path in paths {
            if self.attachments.iter().any(|a| &a.path == path) {
                continue;
            }
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_owned();
            self.attachments.push(PendingAttachment {
                key: path.to_string_lossy().into_owned(),
                path: path.clone(),
                preview: self.attachment_preview_file(path, &name),
                snippet: Self::attachment_snippet(path, &name),
                name,
                handle: None,
                bytes: None,
            });
        }
    }

    pub fn add_attachment_handles(&mut self, handles: &[FileHandle]) {
        if !self.can_attach() || (self.route == ActiveRoute::Requests && !self.can_paste_attachment()) {
            return;
        }
        static NEXT_ATTACHMENT_ID: AtomicU64 = AtomicU64::new(1);
        for handle in handles {
            if let Some(path) = handle.path() {
                if self.attachments.iter().any(|a| a.path == path) {
                    continue;
                }
                let name = if handle.name().is_empty() {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("file")
                        .to_owned()
                } else {
                    handle.name().to_owned()
                };
                self.attachments.push(PendingAttachment {
                    key: path.to_string_lossy().into_owned(),
                    path: path.to_path_buf(),
                    preview: self.attachment_preview_file(path, &name),
                    snippet: Self::attachment_snippet(path, &name),
                    name,
                    handle: Some(handle.clone()),
                    bytes: None,
                });
            } else {
                let seq = NEXT_ATTACHMENT_ID.fetch_add(1, Ordering::Relaxed);
                let name = if handle.name().is_empty() {
                    format!("file-{seq}")
                } else {
                    handle.name().to_owned()
                };
                let key = format!("handle-{seq}");
                if is_image_path(&name) {
                    Self::load_attachment_thumbnail(key.clone(), handle.clone());
                }
                self.attachments.push(PendingAttachment {
                    key,
                    path: PathBuf::new(),
                    name,
                    handle: Some(handle.clone()),
                    bytes: None,
                    preview: None,
                    snippet: None,
                });
            }
        }
    }

    pub(crate) fn pending_attachments(&mut self) -> impl Iterator<Item = &mut PendingAttachment> {
        self.attachments.iter_mut()
            .chain(&mut self.requests.chat.attachments)
            .chain(self.requests.drafts.values_mut().flat_map(|d| &mut d.attachments))
    }

    pub fn remove_attachment(&mut self, index: usize) {
        if self.route == ActiveRoute::Requests && self.requests.sending { return; }
        if index < self.attachments.len() {
            self.attachments.remove(index);
        }
    }

    pub fn can_paste_attachment(&self) -> bool {
        if !self.can_attach() {
            return false;
        }
        if self.screen != Screen::Main || !matches!(self.modal, ActiveModal::None) {
            return false;
        }
        if self.route == ActiveRoute::Requests {
            return self.requests.responding.is_some() && !self.requests.sending;
        }
        if !matches!(self.route, ActiveRoute::Chat(_) | ActiveRoute::NewChat) {
            return false;
        }
        let secret_active = self
            .current
            .as_ref()
            .is_some_and(|cur| cur.requests.iter().any(|r| r.is_secret()));
        !secret_active
    }

    pub fn handle_clipboard_paste(&mut self, content: &ClipboardContent) -> bool {
        if !self.can_attach() {
            return false;
        }
        let mut attached = false;
        if !content.files().is_empty() {
            self.add_attachments(content.files());
            if let [file] = content.files()
                && file.file_name().is_some_and(|name| name == content.text())
            {
                return true;
            }
            attached = true;
        } else if let Some(img) = content.image() {
            #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
            match save_pasted_png(img.png()) {
                Ok(path) => {
                    self.add_attachments(&[path]);
                    attached = true;
                }
                Err(err) => {
                    self.banner_error = Some(format!("Could not attach pasted image: {err}"));
                }
            }
            #[cfg(any(target_arch = "wasm32", target_os = "android"))]
            {
                static NEXT_PASTE_ID: AtomicU64 = AtomicU64::new(1);
                let seq = NEXT_PASTE_ID.fetch_add(1, Ordering::Relaxed);
                let name = format!("pasted-image-{seq}.png");
                self.attachments.push(PendingAttachment {
                    key: name.clone(),
                    path: PathBuf::from(&name),
                    name,
                    handle: None,
                    bytes: Some(img.png().to_vec()),
                    preview: Some(self.image_cache.load_scaled(
                        Arc::<[u8]>::from(img.png()),
                        ATTACHMENT_THUMB_PT,
                        2.0,
                    )),
                    snippet: None,
                });
                attached = true;
            }
        }
        attached && content.text().is_empty()
    }

    pub fn answer_approval(&mut self, request_id: String, choice: String) {
        if let Some(ref mut cur) = self.current {
            cur.requests.retain(|r| r.id() != request_id);
        }
        self.send_cmd(BackendCmd::AnswerRequest {
            request_id,
            result: RequestAnswer::ApprovalChoice(contracts::ApprovalChoice { choice }),
        });
    }

    pub fn answer_secret(&mut self, request_id: String, value: Option<String>) {
        if let Some(ref mut cur) = self.current {
            cur.requests.retain(|r| r.id() != request_id);
        }
        self.secret_dock_input = TextEdit::default();
        self.secret_dock_revealed = false;
        let result = match value {
            Some(value) => RequestAnswer::SecretAnswer(contracts::SecretAnswer { value }),
            None => RequestAnswer::DeclineSecret(contracts::DeclineSecret {
                declined: crate::wire::True,
            }),
        };
        self.send_cmd(BackendCmd::AnswerRequest { request_id, result });
    }

    pub fn set_clarify_choice(&mut self, request_id: &str, qid: &str, value: String) {
        self.clarify_answers
            .entry(request_id.to_owned())
            .or_default()
            .insert(qid.to_owned(), TextEdit::new(value));
    }

    pub fn submit_clarify(&mut self, request_id: String) {
        let answers: HashMap<String, Option<String>> = self
            .clarify_answers
            .remove(&request_id)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(k, v)| {
                let t = v.text.trim().to_owned();
                (!t.is_empty()).then_some((k, Some(t)))
            })
            .collect();
        if answers.is_empty() {
            return;
        }
        if let Some(ref mut cur) = self.current {
            cur.requests.retain(|r| r.id() != request_id);
        }
        self.send_cmd(BackendCmd::AnswerRequest {
            request_id,
            result: RequestAnswer::ClarifyAnswers(contracts::ClarifyAnswers { answers }),
        });
    }

    pub fn open_search(&mut self) {
        self.close_account_signin();
        self.mobile_drawer_open = false;
        self.close_popovers();
        self.modal = ActiveModal::Search;
        self.search_input = TextEdit::default();
        self.search_hits.clear();
        self.search_loading = false;
        self.search_sel = 0;
        if !self.demo_mode {
            self.send_cmd(BackendCmd::LoadArchivedSessions);
        }
    }

    pub fn trigger_search(&mut self) {
        let q = self.search_input.text.trim().to_owned();
        self.search_sel = 0;
        if !self.owner() || q.chars().count() < 2 {
            self.search_hits.clear();
            self.search_loading = false;
            return;
        }
        if self.demo_mode {
            self.search_hits = vec![SearchHit {
                id: "ses-4".into(),
                title: "ERP Q4 margin tie-out".into(),
                snippet: format!("…the {q} numbers tie out against the ledger export"),
                archived: false,
                snoozed_until: None,
                at: chrono::Utc::now().timestamp() as f64 - 86_400.0,
            }];
            return;
        }
        self.search_loading = true;
        self.send_cmd(BackendCmd::Search { query: q });
    }

    /// Title matches, then message matches not already shown. Find is the only place to
    /// browse snoozed chats, so include all of them when the query is empty.
    pub fn search_rows(&self) -> Vec<SearchRow> {
        let fold = rune_kit::search::Fold::default();
        let q = self.search_input.text.trim();
        let mut rows: Vec<SearchRow> = self
            .sessions
            .iter()
            .filter(|r| fold.contains(&r.title, q))
            .take(SEARCH_SECTION_ROWS)
            .map(|r| SearchRow {
                section: SearchSection::Chats,
                id: r.id.clone(),
                title: r.title.clone(),
                snippet: None,
                archived: false,
                snoozed_until: None,
                notifications: r.is_notifications(),
                at: r.started_at,
            })
            .collect();
        let mut seen: HashSet<&str> = self.sessions.iter().map(|r| r.id.as_str()).collect();
        for sn in &self.snoozed_sessions {
            if fold.contains(&sn.title, q) && seen.insert(&sn.id) {
                rows.push(SearchRow {
                    section: SearchSection::Snoozed,
                    id: sn.id.clone(),
                    title: sn.title.clone(),
                    snippet: None,
                    archived: false,
                    snoozed_until: Some(sn.snoozed_until),
                    notifications: false,
                    at: sn.started_at,
                });
            }
        }
        let archived_limit = rows.len() + SEARCH_SECTION_ROWS;
        for arc in &self.archived_sessions {
            if rows.len() >= archived_limit {
                break;
            }
            if fold.contains(&arc.title, q) && seen.insert(&arc.id) {
                rows.push(SearchRow {
                    section: SearchSection::Archived,
                    id: arc.id.clone(),
                    title: arc.title.clone(),
                    snippet: None,
                    archived: true,
                    snoozed_until: None,
                    notifications: false,
                    at: arc.started_at,
                });
            }
        }
        let shown: HashSet<String> = rows.iter().map(|r| r.id.clone()).collect();
        let mut matched = HashSet::new();
        for hit in &self.search_hits {
            if !shown.contains(&hit.id) && matched.insert(hit.id.as_str()) {
                rows.push(SearchRow {
                    section: SearchSection::Messages,
                    id: hit.id.clone(),
                    title: hit.title.clone(),
                    snippet: Some(hit.snippet.clone()),
                    archived: hit.archived,
                    snoozed_until: hit.snoozed_until,
                    notifications: false,
                    at: hit.at,
                });
            }
        }
        rows
    }

    /// Moves the search selection by `by` rows, stopping at either end, and keeps it in view.
    pub fn step_search(&mut self, by: isize, tx: &mut Tx) {
        let rows = self.search_rows();
        if rows.is_empty() {
            return;
        }
        self.search_sel = self
            .search_sel
            .saturating_add_signed(by)
            .min(rows.len() - 1);
        tx.scroll_into_view_in("search-results", format!("sr-{}", rows[self.search_sel].id));
    }

    /// Opens the chat on a search row; an archived one goes back in the list first.
    pub fn open_search_row(&mut self, row: &SearchRow, tx: &mut Tx) {
        self.close_modal();
        if row.archived {
            self.archived_sessions.retain(|a| a.id != row.id);
            self.send_cmd(BackendCmd::ArchiveSession {
                session: row.id.clone(),
                archived: false,
            });
        }
        self.open_session(row.id.clone(), tx);
    }

    pub fn start_rename(&mut self, session_id: String) {
        let title = self
            .sessions
            .iter()
            .find(|s| s.id == session_id)
            .map(|s| s.title.clone())
            .or_else(|| {
                self.snoozed_sessions
                    .iter()
                    .find(|s| s.id == session_id)
                    .map(|s| s.title.clone())
            })
            .unwrap_or_default();
        self.rename_input = TextEdit::new(title);
        self.close_popovers();
        self.modal = ActiveModal::RenameChat { session_id };
    }

    pub fn start_snooze(&mut self, session_id: String) {
        let (date, time) = default_snooze_inputs();
        self.snooze_date_input = TextEdit::new(date);
        self.snooze_time_input = TextEdit::new(time);
        self.snooze_error = None;
        self.close_popovers();
        self.modal = ActiveModal::SnoozeChat { session_id };
    }

    pub fn snooze_session(&mut self, session_id: String, until: f64) {
        let title = self
            .sessions
            .iter()
            .find(|s| s.id == session_id)
            .map(|s| s.title.clone())
            .or_else(|| {
                self.snoozed_sessions
                    .iter()
                    .find(|s| s.id == session_id)
                    .map(|s| s.title.clone())
            })
            .unwrap_or_default();
        let started_at = self
            .sessions
            .iter()
            .find(|s| s.id == session_id)
            .map(|s| s.started_at)
            .unwrap_or_else(|| chrono::Utc::now().timestamp() as f64);
        self.sessions.retain(|x| x.id != session_id);
        self.snoozed_sessions.retain(|x| x.id != session_id);
        self.snoozed_sessions.push(SnoozedSession {
            id: session_id.clone(),
            title,
            started_at,
            snoozed_until: until,
        });
        self.snoozed_sessions
            .sort_by(|a, b| a.snoozed_until.total_cmp(&b.snoozed_until));
        if matches!(&self.route, ActiveRoute::Chat(id) if id == &session_id) {
            self.reset_chat_files();
            self.route = ActiveRoute::NewChat;
            self.current = None;
            self.show_route_in_address();
        }
        self.close_modal();
        self.close_popovers();
        self.send_cmd(BackendCmd::SnoozeSession {
            session: session_id,
            until: Some(until),
        });
    }

    pub fn commit_custom_snooze(&mut self) {
        let ActiveModal::SnoozeChat { ref session_id } = self.modal else {
            return;
        };
        let sid = session_id.clone();
        match parse_custom_snooze(&self.snooze_date_input.text, &self.snooze_time_input.text) {
            Ok(until) => self.snooze_session(sid, until),
            Err(msg) => self.snooze_error = Some(msg.to_owned()),
        }
    }

    pub fn unsnooze_session(&mut self, session_id: String) {
        self.close_popovers();
        self.snoozed_sessions.retain(|x| x.id != session_id);
        for hit in self.search_hits.iter_mut().filter(|hit| hit.id == session_id) {
            hit.snoozed_until = None;
        }
        self.send_cmd(BackendCmd::SnoozeSession {
            session: session_id,
            until: None,
        });
    }

    pub fn commit_rename(&mut self) {
        let ActiveModal::RenameChat { session_id } = std::mem::take(&mut self.modal) else {
            return;
        };
        let title = self.rename_input.text.trim().to_owned();
        if title.is_empty() {
            return;
        }
        if let Some(row) = self.sessions.iter_mut().find(|r| r.id == session_id) {
            row.title = title.clone();
        }
        if let Some(row) = self.snoozed_sessions.iter_mut().find(|r| r.id == session_id) {
            row.title = title.clone();
        }
        if let Some(ref mut cur) = self.current
            && cur.session == session_id
        {
            cur.title = title.clone();
        }
        self.send_cmd(BackendCmd::RenameSession {
            session: session_id,
            title,
        });
    }

    pub fn open_group_picker(&mut self, session_id: String) {
        self.close_popovers();
        self.modal = ActiveModal::GroupPicker { session_id };
        self.group_picker_input = TextEdit::default();
        if !self.demo_mode {
            self.send_cmd(BackendCmd::LoadGroups);
        }
    }

    pub fn start_group_rename(&mut self, group: &ChatGroup) {
        self.close_popovers();
        self.modal = ActiveModal::RenameGroup {
            group_id: group.id.clone(),
        };
        self.group_rename_input = TextEdit::new(group.name.clone());
    }

    pub fn commit_group_rename(&mut self) {
        let ActiveModal::RenameGroup { group_id: gid } = std::mem::take(&mut self.modal) else {
            return;
        };
        let name = self.group_rename_input.text.trim().to_owned();
        if name.is_empty() {
            return;
        }
        for row in &mut self.sessions {
            if let Some(ref mut g) = row.group
                && g.id == gid
            {
                g.name = name.clone();
            }
        }
        self.send_cmd(BackendCmd::UpdateGroup {
            group: gid,
            body: UpdateGroup {
                name: Some(name),
                ..Default::default()
            },
        });
    }

    pub fn start_edit_preset(&mut self, existing: Option<ModelPreset>) {
        self.reset_form();
        let base = existing.unwrap_or_else(|| {
            let def = self.default_model.clone().unwrap_or_default();
            let id = format!("preset-{}", chrono::Utc::now().timestamp_millis());
            ModelPreset {
                id,
                name: String::new(),
                icon: String::new(),
                instructions: None,
                pick: ModelPresetPick {
                    provider: def.provider,
                    model: def.model,
                    effort: def.effort.unwrap_or_default(),
                    speed: def.speed.unwrap_or_default(),
                },
            }
        });
        self.settings.preset_name_input = TextEdit::new(base.name.clone());
        self.settings.preset_icon_input = TextEdit::new(base.icon.clone());
        self.settings.preset_instructions_input =
            TextEdit::new(base.instructions.clone().unwrap_or_default());
        self.settings.preset_model_filter = TextEdit::default();
        self.settings.preset_effort.close();
        self.settings.preset_speed.close();
        self.settings.preset_editor_from_manage = matches!(self.modal, ActiveModal::ManagePresets);
        self.modal = ActiveModal::EditPreset(base);
    }

    pub fn open_manage_presets(&mut self) {
        self.settings.preset_delete_confirm = None;
        self.modal = ActiveModal::ManagePresets;
    }

    /// Closes the preset editor, back to Manage presets when it was opened from there.
    pub fn close_preset_editor(&mut self) {
        self.reset_form();
        if std::mem::take(&mut self.settings.preset_editor_from_manage) {
            self.open_manage_presets();
        } else {
            self.modal = ActiveModal::None;
        }
    }

    pub fn save_editing_preset(&mut self, tx: &mut Tx) {
        if self.settings.saving { return; }
        let ActiveModal::EditPreset(mut preset) = self.modal.clone() else {
            return;
        };
        let name = self.settings.preset_name_input.text.trim().to_owned();
        if name.is_empty() {
            self.settings.form_error = Some("Give the preset a name.".to_owned());
            return;
        }
        preset.name = name;
        preset.icon = self.settings.preset_icon_input.text.trim().to_owned();
        let instr = self.settings.preset_instructions_input.text.trim().to_owned();
        preset.instructions = (!instr.is_empty()).then_some(instr);
        self.settings.form_error = None;
        if self.demo_mode {
            if let Some(existing) = self
                .model_picks
                .presets
                .iter_mut()
                .find(|p| p.id == preset.id)
            {
                *existing = preset;
            } else {
                self.model_picks.presets.push(preset);
            }
            self.confirm("Preset saved", tx);
            return;
        }
        self.settings.saving = true;
        self.send_cmd(BackendCmd::SaveModelPreset { form: self.settings.form, preset });
    }

    pub fn apply_event(&mut self, event: BackendEvent, tx: &mut Tx) {
        // Events already queued on the UI thread can arrive after sign-out.
        if self.backend.is_some() && matches!(self.screen, Screen::SignIn | Screen::Connect) {
            match event {
                BackendEvent::SignInComplete { .. } | BackendEvent::SignInFailed(_)
                | BackendEvent::SignInUrl { .. } if self.signing_in => {}
                #[cfg(target_arch = "wasm32")]
                BackendEvent::PasskeyDone if self.signing_in => {}
                BackendEvent::AppUpdate(_) | BackendEvent::QuitForUpdate => {}
                _ => return,
            }
        }
        match event {
            BackendEvent::Access(generation, result) => self.access_result(generation, result, tx),
            BackendEvent::Services(generation, result) => self.services_loaded(generation, result, tx),
            BackendEvent::MeLoaded { origin, me } => {
                if let Some(old) = &self.me
                    && old.signed_in
                    && (!me.signed_in || old.role != me.role || old.account_id != me.account_id
                        || self.origin_str() != origin)
                {
                    let cookie = self.config.cookie.take();
                    self.clear_login();
                    if me.signed_in {
                        self.config.cookie = cookie;
                    }
                }
                self.config.origin = Some(origin);
                self.config.save();
                self.connected = me.connected;
                let signed_in = me.signed_in;
                if let Some(ref name) = me.name {
                    self.settings.name_input = TextEdit::new(name.clone());
                }
                self.me = Some(me);
                if !self.can_attach() {
                    self.attachments.clear();
                }
                if signed_in && matches!(self.auth_link, Some(crate::links::AuthLink::Desktop(_))) {
                    self.screen = Screen::ApproveDesktop;
                    self.signing_in = false;
                } else if signed_in {
                    if self.auth_link.is_some() {
                        self.finish_auth_link();
                    }
                    self.screen = Screen::Main;
                    self.signing_in = false;
                    self.auth_error = None;
                    #[cfg(target_arch = "wasm32")]
                    if let Some(result) = self.service_return.take() {
                        self.finish_service_return(result, tx);
                    }
                    if let Some(link) = self.start_link.take() {
                        self.open_address(&link, tx);
                    } else if self.route == ActiveRoute::Settings(SettingsPage::Usage) {
                        self.reload_usage();
                    }
                } else {
                    self.screen = Screen::SignIn;
                }
            }
            BackendEvent::NameSaved(name) => {
                if let Some(ref mut me) = self.me {
                    me.name = Some(name.clone());
                }
                self.settings.name_input = TextEdit::new(name);
                self.setting_result(Setting::Name, Ok(()), tx);
            }
            BackendEvent::SignedOut => {
                self.send_cmd(BackendCmd::Disconnect);
                self.clear_login();
                tx.set_title("Nako");
            }
            BackendEvent::SignInUrl { url } => {
                if let Err(err) = tx.open_url(&url) {
                    self.auth_error =
                        Some(format!("Open this link in your browser: {url} ({err})"));
                }
            }
            BackendEvent::SignInComplete { origin, cookie } => {
                self.signing_in = false;
                self.auth_error = None;
                self.config.origin = Some(origin.clone());
                self.config.cookie = Some(cookie.clone());
                self.config.save();
                self.screen = Screen::Main;
                self.send_cmd(BackendCmd::Connect {
                    origin,
                    cookie: Some(cookie),
                });
            }
            BackendEvent::SignInFailed(err) => {
                self.signing_in = false;
                self.auth_error = Some(err);
            }
            #[cfg(target_arch = "wasm32")]
            BackendEvent::PasskeyDone => {
                self.signing_in = false;
                if matches!(
                    self.auth_link,
                    Some(crate::links::AuthLink::Setup(_) | crate::links::AuthLink::SignInFailed)
                ) {
                    self.finish_auth_link();
                }
                self.screen = Screen::Main;
                let origin = self.origin_str();
                self.send_cmd(BackendCmd::Connect {
                    origin,
                    cookie: None,
                });
            }
            BackendEvent::WsLinked(linked) => {
                self.linked = linked;
                self.machines.refresh_at = 0.0;
            }
            BackendEvent::HubConnected(build) => {
                self.connected = true;
                self.machines.refresh_at = 0.0;
                self.connection_settled = true;
                if build.is_some() {
                    self.agent = build;
                }
                self.load_modules();
                self.send_cmd(BackendCmd::RefreshSessions);
                if let ActiveRoute::Chat(ref id) = self.route {
                    self.refresh_session(id.clone());
                    self.ensure_group_overview(true);
                }
            }
            BackendEvent::HubDisconnected => {
                self.connected = false;
                self.hide_desktops();
                self.connection_settled = true;
                self.agent = None;
            }
            BackendEvent::AgentBuild(build) => {
                self.agent = Some(build);
            }
            BackendEvent::SessionsLoaded(rows) => {
                let first_load = !self.sessions_loaded;
                self.sessions = rows;
                self.resolve_mentions();
                if let Some(cur) = self.current.as_mut()
                    && matches!(&self.route, ActiveRoute::Chat(id) if id == &cur.session)
                    && let Some(row) = self.sessions.iter().find(|r| r.id == cur.session)
                {
                    cur.title = row.title.clone();
                    tx.set_title(format!("{} - Nako", row.title));
                }
                self.sessions_loaded = true;
                self.connection_settled = true;
                if first_load
                    && !self.demo_mode
                    && matches!(self.route, ActiveRoute::NewChat)
                    && let Some(saved_id) = self.config.last_session.clone()
                    && self.sessions.iter().any(|r| r.id == saved_id)
                {
                    self.open_session(saved_id, tx);
                }
                self.ensure_group_overview(false);
            }
            BackendEvent::SnoozedSessionsLoaded(rows) => {
                self.snoozed_sessions = rows;
            }
            BackendEvent::ArchivedSessionsLoaded(rows) => {
                self.archived_sessions = rows;
            }
            BackendEvent::CommandsLoaded(cmds) => {
                self.commands = cmds;
            }
            BackendEvent::MachineLoadLoaded(load) => {
                self.machine_load = load;
            }
            BackendEvent::CacheWarningsLoaded(warnings) => {
                self.cache_warnings = warnings;
            }
            BackendEvent::DefaultModelLoaded(choice) => {
                self.remember_provider_icons(choice.providers.iter().flatten().map(|p| {
                    (p.provider.as_str(), p.icon.as_deref().unwrap_or_default())
                }));
                if self.default_model.is_some() {
                    self.load_member_chat_model();
                }
                self.default_model = Some(choice);
            }
            BackendEvent::ModelPicksLoaded(picks) => {
                self.model_picks = picks;
            }
            BackendEvent::SessionLoaded {
                mut session,
                refresh,
                since,
            } => {
                let matches_route =
                    matches!(&self.route, ActiveRoute::Chat(id) if id == &session.session);
                if !matches_route {
                    return;
                }
                self.loading_session = false;
                if self.chat_running() != session.running {
                    self.refresh_chat_desktops(tx);
                }
                if let Some(live) = session.live.clone() {
                    if session.running {
                        self.live = live;
                    } else {
                        self.live = Live::default();
                        self.clear_live_tool_expansions(&session.session);
                    }
                } else if !session.running {
                    self.live = Live::default();
                    self.clear_live_tool_expansions(&session.session);
                }
                tx.set_title(format!("{} - Nako", session.title));
                if let Some(from) = since
                    && let Some(ref mut cur) = self.current
                    && cur.session == session.session
                {
                    cur.messages =
                        crate::model::merge_session_page(&cur.messages, session.messages, from);
                    cur.refresh_from = session
                        .refresh_from
                        .or_else(|| crate::model::last_row_id(&cur.messages))
                        .or(Some(from));
                    cur.merge_chat_titles(session.chat_titles);
                    cur.title = session.title;
                    cur.source = session.source;
                    cur.running = session.running;
                    cur.status = session.status;
                    cur.requests = session.requests;
                    cur.live = session.live;
                    cur.queued = session.queued;
                    cur.prs = session.prs;
                    cur.moved_to = session.moved_to;
                    prune_outbox(
                        &mut self.outbox,
                        &cur.session,
                        &cur.messages,
                        cur.queued.as_deref().unwrap_or(&[]),
                    );
                    let snapshot = cur.clone();
                    self.cache_session(snapshot);
                } else {
                    if session.refresh_from.is_none() {
                        session.refresh_from = crate::model::last_row_id(&session.messages);
                    }
                    prune_outbox(
                        &mut self.outbox,
                        &session.session,
                        &session.messages,
                        session.queued.as_deref().unwrap_or(&[]),
                    );
                    let snapshot = session.clone();
                    self.current = Some(session);
                    self.cache_session(snapshot);
                    if !refresh {
                        self.chat_at_bottom = true;
                        tx.settle();
                        tx.scroll_to_bottom_instant("chat-scroll");
                    }
                }
                self.sync_chat_files();
            }
            BackendEvent::OlderLoaded {
                session_id,
                before,
                older,
            } => {
                if matches!(&self.route, ActiveRoute::Chat(id) if id == &session_id) {
                    self.loading_older = false;
                }
                if let Some(ref mut cur) = self.current
                    && cur.session == session_id
                    && cur.older_cursor() == Some(before)
                {
                    if !self.chat_at_bottom {
                        let notes = self
                            .command_notes
                            .get(&session_id)
                            .map(Vec::as_slice)
                            .unwrap_or(&[]);
                        if let Some(anchor) =
                            crate::model::first_anchor_block_key(&cur.messages, notes)
                        {
                            tx.keep_on_screen(anchor);
                        }
                    }
                    let prepended = older.messages.len();
                    cur.merge_chat_titles(older.chat_titles);
                    let mut merged = older.messages;
                    merged.append(&mut cur.messages);
                    cur.messages = merged;
                    if prepended > 0
                        && let Some(notes) = self.command_notes.get_mut(&session_id)
                    {
                        for note in notes {
                            note.at += prepended;
                        }
                    }
                    cur.start = if older.cursor.is_none() && older.start >= before {
                        0
                    } else {
                        older.start
                    };
                    cur.cursor = older.cursor.map(|c| if c >= before { 0 } else { c });
                    if cur.refresh_from.is_none() {
                        cur.refresh_from = crate::model::last_row_id(&cur.messages);
                    }
                    let snapshot = cur.clone();
                    self.cache_session(snapshot);
                    self.sync_chat_files();
                }
            }
            BackendEvent::ProcessesLoaded {
                session_id,
                processes,
            } => {
                if matches!(&self.route, ActiveRoute::Chat(id) if id == &session_id) {
                    self.processes = processes;
                }
            }
            BackendEvent::ProcessLogLoaded { process_id, output } => {
                self.modal = ActiveModal::ProcessLog {
                    pid: process_id,
                    output,
                };
            }
            BackendEvent::SessionModelLoaded { session_id, choice } => {
                self.remember_provider_icons(choice.providers.iter().flatten().map(|p| {
                    (p.provider.as_str(), p.icon.as_deref().unwrap_or_default())
                }));
                self.session_models.insert(session_id, choice);
            }
            BackendEvent::ModelConfirmationNeeded {
                session_id,
                pick,
                confirmation,
                message,
            } => {
                self.modal = ActiveModal::ModelConfirm(ModelConfirmState {
                    session_id,
                    pick,
                    confirmation,
                    message,
                });
            }
            BackendEvent::StatusChanged {
                session,
                status,
                unread,
            } => {
                if session.is_empty() {
                    self.send_cmd(BackendCmd::RefreshSessions);
                    if let Some(ref cur) = self.current
                        && !cur.running
                    {
                        self.refresh_session(cur.session.clone());
                    }
                    return;
                }
                let is_open = matches!(&self.route, ActiveRoute::Chat(id) if id == &session);
                let mut needs_group_refresh = false;
                if let Some(row) = self.sessions.iter_mut().find(|r| r.id == session) {
                    row.status = status;
                    row.finished = unread && !is_open;
                    if row.group.is_some() {
                        needs_group_refresh = true;
                    }
                } else {
                    self.send_cmd(BackendCmd::RefreshSessions);
                }
                if needs_group_refresh {
                    self.send_cmd(BackendCmd::RefreshSessions);
                }
            }
            BackendEvent::RequestAdded { session, request } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                    && !cur.requests.iter().any(|r| r.id() == request.id())
                {
                    cur.requests.push(request);
                }
            }
            BackendEvent::RequestClosed { session, id } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.requests.retain(|r| r.id() != id);
                }
            }
            BackendEvent::Alert {
                session,
                title,
                body,
            } => {
                #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
                if self.config.notifications && !rune_notify::app_focused() {
                    let mut note = rune_notify::Notification::new(
                        session.as_deref().unwrap_or("nako-alert"),
                        &title,
                    )
                    .body(&body)
                    .sound(true);
                    if let Some(ref sid) = session {
                        note = note.info("session", sid);
                    }
                    let _ = rune_notify::post(&note);
                }
                #[cfg(any(target_arch = "wasm32", target_os = "android"))]
                let _ = (session, title, body);
            }
            BackendEvent::SessionMoved { from, to } => {
                for item in &mut self.outbox {
                    if item.session == from {
                        item.session = to.clone();
                    }
                }
                self.invalidate_cached_session(&from);
                if matches!(&self.route, ActiveRoute::Chat(id) if id == &from) {
                    #[cfg(target_arch = "wasm32")]
                    crate::web_auth::replace_page_hash(&format!("{}{to}", crate::links::CHAT_HREF));
                    self.open_session(to, tx);
                }
                self.send_cmd(BackendCmd::RefreshSessions);
            }
            BackendEvent::TurnStarted { session } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.running = true;
                    self.refresh_chat_desktops(tx);
                    self.live = Live::default();
                    self.clear_live_tool_expansions(&session);
                    self.send_cmd(BackendCmd::LoadProcesses {
                        session: session.clone(),
                    });
                }
            }
            BackendEvent::LiveMessageUpdate { session, message } => {
                if self.current.as_ref().is_some_and(|c| c.session == session) {
                    let after = self.live.tools.len() as u32;
                    if let Some(existing) =
                        self.live.messages.iter_mut().find(|m| m.id == message.id)
                    {
                        if existing.text != message.text {
                            existing.text = message.text;
                            existing.after = Some(after);
                        }
                    } else {
                        self.live.messages.push(LiveMessage {
                            id: message.id,
                            text: message.text,
                            after: Some(after),
                        });
                    }
                }
            }
            BackendEvent::LiveToolUpdate { session, tool } => {
                if self.current.as_ref().is_some_and(|c| c.session == session) {
                    if self.desktops.session.is_some()
                        && self.desktops.active.is_none()
                        && !self.desktops.loading
                        && matches!(tool.name.as_str(), "desktop" | "browser_exec" | "tool_call")
                    {
                        self.update_desktop_preview(tx);
                    }
                    if !tool.id.is_empty() {
                        if let Some(existing) = self.live.tools.iter_mut().find(|t| t.id == tool.id)
                        {
                            *existing = tool;
                        } else {
                            self.live.tools.push(tool);
                        }
                    } else {
                        self.live.tools.push(tool);
                    }
                }
            }
            BackendEvent::MessageQueued { session, item } => {
                self.outbox
                    .retain(|o| !(o.session == session && o.id == item.id));
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.running = true;
                    upsert_queued(&mut cur.queued, item);
                }
            }
            BackendEvent::MessageDelivered {
                session,
                client_id,
                delivery,
            } => match delivery {
                MessageDelivery::Stopped => {
                    self.outbox
                        .retain(|o| !(o.session == session && o.id == client_id));
                }
                MessageDelivery::Queued {
                    id,
                    text,
                    timestamp,
                } => {
                    // A queued event may already have arrived and been followed by a steer.
                    let before = self.outbox.len();
                    self.outbox
                        .retain(|o| !(o.session == session && (o.id == client_id || o.id == id)));
                    if let Some(ref mut cur) = self.current
                        && cur.session == session
                        && self.outbox.len() < before
                    {
                        cur.running = true;
                        upsert_queued(
                            &mut cur.queued,
                            QueuedMessage {
                                id,
                                text,
                                timestamp,
                                images: None,
                            },
                        );
                    }
                }
                MessageDelivery::Started { row_id, timestamp } => {
                    if let Some(item) = self
                        .outbox
                        .iter_mut()
                        .find(|o| o.session == session && o.id == client_id)
                    {
                        item.delivery = OutboxDelivery::Sent;
                        item.row_id = row_id;
                        if let Some(ts) = timestamp {
                            item.timestamp = ts;
                        }
                    }
                    if let Some(ref mut cur) = self.current
                        && cur.session == session
                    {
                        cur.running = true;
                        prune_outbox(
                            &mut self.outbox,
                            &cur.session,
                            &cur.messages,
                            cur.queued.as_deref().unwrap_or(&[]),
                        );
                    }
                }
            },
            BackendEvent::MessageSendFailed {
                session,
                client_id,
                error,
            } => {
                self.outbox
                    .retain(|o| !(o.session == session && o.id == client_id));
                self.banner_error = Some(error);
            }
            BackendEvent::SendNowFinished { session, error } => {
                self.sending_now.remove(&session);
                if let Some(error) = error {
                    self.banner_error = Some(error);
                }
            }
            BackendEvent::MessageSteered {
                session,
                id,
                row_id,
            } => {
                let fallback = self
                    .outbox
                    .iter()
                    .position(|o| o.session == session && o.id == id)
                    .map(|pos| self.outbox.remove(pos));
                if self.current.as_ref().is_some_and(|c| c.session == session) {
                    self.refresh_session(session.clone());
                    if let Some(ref mut cur) = self.current {
                        promote_steered_message(cur, &id, row_id, fallback);
                    }
                }
            }
            BackendEvent::TurnSynced {
                session,
                live,
                queued,
            } => {
                let queued_ids: HashSet<&str> = queued.iter().map(|q| q.id.as_str()).collect();
                self.outbox
                    .retain(|o| !(o.session == session && queued_ids.contains(o.id.as_str())));
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    let resumed = !cur.running;
                    cur.running = true;
                    cur.queued = Some(queued);
                    if resumed {
                        self.refresh_chat_desktops(tx);
                    }
                    if let Some(l) = live {
                        self.live = l;
                    }
                }
            }
            BackendEvent::TurnCompleted { session } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.running = false;
                    cur.queued = Some(Vec::new());
                    self.refresh_chat_desktops(tx);
                    // Keep `self.live` visible until `SessionLoaded` returns the persisted
                    // assistant reply so the reply never flashes away.
                    self.refresh_session(session.clone());
                    self.send_cmd(BackendCmd::LoadProcesses {
                        session: session.clone(),
                    });
                }
                if self.group_dock.stage == GroupDockStage::Chat
                    && self.group_dock.mini_id.as_deref() == Some(session.as_str())
                {
                    let since = self
                        .mini_threads
                        .get(&session)
                        .and_then(|c| c.refresh_from);
                    self.send_cmd(BackendCmd::LoadMiniThread {
                        session: session.clone(),
                        since,
                    });
                }
                if self.current_session_group().is_some() {
                    self.ensure_group_overview(true);
                }
            }
            BackendEvent::SessionTitleChanged { session, title } => {
                if let Some(row) = self.sessions.iter_mut().find(|r| r.id == session) {
                    row.title = title.clone();
                }
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.title = title.clone();
                    tx.set_title(format!("{title} - Nako"));
                }
            }
            BackendEvent::SessionCreated { session } => {
                self.send_cmd(BackendCmd::RefreshSessions);
                self.open_session(session, tx);
            }
            BackendEvent::CommandOutput { session, text } => {
                let at = self
                    .current
                    .as_ref()
                    .filter(|c| c.session == session)
                    .map(|c| c.messages.len())
                    .unwrap_or(0);
                let notes = self.command_notes.entry(session).or_default();
                let key = format!("note-{}", notes.len());
                notes.push(CommandNote { key, at, text });
                tx.scroll_to_bottom("chat-scroll");
            }
            BackendEvent::SearchResults { query, hits } => {
                if self.search_input.text.trim() == query {
                    self.search_hits = hits;
                    self.search_loading = false;
                }
            }
            #[cfg(not(target_arch = "wasm32"))]
            BackendEvent::PreviewFetched { request, bytes }
                if self.chat_files.video.as_ref().is_some_and(|v| v.waiting_for(&request)) =>
            {
                self.receive_video(bytes);
            }
            BackendEvent::PreviewFetched { request, bytes } => {
                if self.chat_files.is_thumbnail(&request) {
                    self.receive_thumbnail(request, bytes);
                } else {
                    self.receive_preview(request, bytes);
                }
            }
            BackendEvent::DownloadFailed(error) => self.download_failed(error),
            BackendEvent::FileFetched { url, bytes } => {
                self.inflight_images.remove(&url);
                self.failed_images.remove(&url);
                let shared: Arc<[u8]> = Arc::from(bytes);
                // Stay on Rune's shared image pages so large photos can't evict each
                // other mid-scroll. Scaled loads need streaming enabled to animate.
                #[cfg(target_os = "android")]
                let img = self.image_cache.load_scaled_with_limits(
                    Arc::clone(&shared),
                    512.0,
                    1.0,
                    rune::ImageLimits::new().with_stream_animations_over(4 * 1024 * 1024),
                );
                #[cfg(not(target_os = "android"))]
                let img = self.image_cache.load(Arc::clone(&shared));
                self.fetched_image_bytes.insert(url.clone(), shared);
                self.fetched_images.insert(url, img);
            }
            BackendEvent::FileFailed { url } => {
                self.inflight_images.remove(&url);
                self.failed_images.insert(url);
            }
            BackendEvent::GroupsLoaded(groups) => {
                self.groups = groups;
                self.resolve_mentions();
            }
            BackendEvent::GroupOverviewLoaded { group, data } => {
                self.group_overviews.insert(group, *data);
            }
            BackendEvent::GroupOverviewFailed { group, error } => {
                let _ = (group, error);
            }
            BackendEvent::GroupArchiveIdleResult { group, result } => {
                self.group_dock.archive_busy = false;
                if self
                    .current_session_group()
                    .is_some_and(|g| g.id == group)
                {
                    if result.dry_run {
                        self.group_dock.archive_preview = Some(result);
                    } else {
                        self.group_dock.archive_preview = None;
                    }
                }
            }
            BackendEvent::MiniThreadLoaded {
                session,
                opened,
                since,
            } => {
                let entry = self.mini_threads.entry(session).or_default();
                let merged = if let Some(from) = since {
                    crate::model::merge_session_page(&entry.messages, opened.messages, from)
                } else {
                    opened.messages
                };
                entry.messages = latest_mini_messages(merged);
                entry.refresh_from = opened
                    .refresh_from
                    .or_else(|| crate::model::last_row_id(&entry.messages))
                    .or(since);
                entry.running = opened.running;
                entry.live = opened.live;
                entry.loaded = true;
                entry.error = None;
            }
            BackendEvent::MiniThreadFailed { session, error } => {
                let entry = self.mini_threads.entry(session).or_default();
                entry.loaded = true;
                entry.error = Some(error);
            }
            BackendEvent::RemoteInvalidated(kind) => match kind {
                "secrets" => self.send_cmd(BackendCmd::LoadSecrets),
                "providers" => self.send_cmd(BackendCmd::LoadProviders),
                "mcp" => self.send_cmd(BackendCmd::LoadMcp),
                "prs" => {
                    if let ActiveRoute::Chat(ref id) = self.route {
                        self.refresh_session(id.clone());
                    }
                }
                _ => {}
            },

            // Settings events
            BackendEvent::PasskeysLoaded(keys) => {
                self.settings.passkeys = keys;
                self.settings.passkeys_loaded = true;
            }
            BackendEvent::SlackJudgeLoaded(choice) => {
                self.settings.slack_judge = choice;
            }
            BackendEvent::VoiceLoaded(v) => {
                self.settings.voice = v;
            }
            BackendEvent::DictationLoaded(state) => {
                if let Some(st) = state {
                    if let Some(ref models) = st.models {
                        self.dictation.models = models.clone();
                    }
                    self.dictation.server = Some(st);
                } else {
                    self.dictation.server = None;
                    self.dictation.models.clear();
                }
            }
            BackendEvent::DictationRecordingStarted => {
                if self.dictation.phase != DictationPhase::Starting {
                    return;
                }
                self.dictation.phase = DictationPhase::Recording;
                self.dictation.elapsed_secs = 0;
                self.dictation.level = 0.0;
            }
            BackendEvent::DictationRecordingTick {
                elapsed_secs,
                level,
            } => {
                if self.dictation.phase == DictationPhase::Recording {
                    self.dictation.elapsed_secs = elapsed_secs;
                    if level != self.dictation.level {
                        self.dictation.level_falling = level < self.dictation.level;
                        self.dictation.level = level;
                    }
                }
            }
            BackendEvent::DictationTranscribing => {
                self.dictation.phase = DictationPhase::Transcribing;
                self.dictation.level = 0.0;
            }
            BackendEvent::DictationTranscript(text) => self.complete_dictation(&text, tx),
            BackendEvent::DictationCancelled => {
                if self.dictation.phase != DictationPhase::Starting {
                    self.reset_dictation();
                }
            }
            BackendEvent::DictationFailed(msg) => {
                self.reset_dictation();
                self.banner_error = Some(msg);
            }
            BackendEvent::ErrorsLoaded { page, append } => {
                self.settings.errors_loading = false;
                if append {
                    self.settings.errors.extend(page.errors);
                } else {
                    self.settings.errors = page.errors;
                }
                self.settings.errors_before = page.before;
            }
            BackendEvent::TimingsLoaded {
                session,
                page,
                append,
            } => {
                if session != self.timings_session() {
                    return;
                }
                self.settings.timings_loading = false;
                if append {
                    self.settings.timings.extend(page.turns);
                } else {
                    self.settings.timings = page.turns;
                }
                self.settings.timings_before = page.before;
            }
            BackendEvent::TurnTimelineLoaded(tl) => {
                self.settings.timeline = Some(tl);
            }
            BackendEvent::UsageLoaded { generation, provider, result } => {
                if generation != self.settings.usage_generation {
                    return;
                }
                match (provider, result) {
                    (Some(provider), result) => self.update_usage_provider(&provider, result),
                    (None, Ok(usage)) => self.load_usage_providers(usage),
                    (None, Err((status, error))) => {
                        self.settings.usage = None;
                        self.settings.usage_error = Some(if status == 404 {
                            "Unavailable on this portal.".to_owned()
                        } else {
                            error
                        });
                    }
                }
            }
            BackendEvent::UsageReset(generation, result) => {
                if generation != self.settings.usage_generation {
                    return;
                }
                let Some(key) = self.settings.usage_resetting.take() else { return };
                match result {
                    Ok(usage) => {
                        self.settings.usage_generation += 1;
                        self.settings.usage_error = None;
                        self.settings.usage = Some(usage);
                        self.setting_result(key, Ok(()), tx);
                    }
                    Err(error) => self.setting_result(key, Err(error), tx),
                }
            }
            BackendEvent::GatewayLogLoaded { generation, result, append } => {
                if generation != self.settings.log_generation {
                    return;
                }
                self.settings.log_loading = false;
                let page = match result {
                    Ok(page) => page,
                    Err(error) => {
                        self.settings.page_error = Some(error);
                        return;
                    }
                };
                self.settings.log_sources = page.sources.unwrap_or_default();
                let selected = &self.settings.log_platform;
                if !selected.is_empty() && selected != "portal"
                    && !self.settings.log_sources.iter().any(|source| source.id == *selected)
                {
                    self.settings.log_platform.clear();
                    self.trigger_gateway_log_load(None);
                    return;
                }
                if append {
                    self.settings.log_rows.extend(page.rows);
                } else {
                    self.settings.log_rows = page.rows;
                }
                self.settings.log_before = page.before;
            }
            BackendEvent::AccountSigninStarted(form, slug, result) => {
                if !matches!(self.modal, ActiveModal::AccountSignin { step: AccountSignin::Starting(id), .. } if id == form) {
                    if let Ok(AccountSigninPrompt::Paste { attempt, .. } | AccountSigninPrompt::Code { attempt, .. }) = result {
                        self.send_cmd(BackendCmd::CancelAccountSignin { slug, attempt });
                    }
                    return;
                }
                let mut step = match result {
                    Ok(AccountSigninPrompt::Paste { attempt, url }) => AccountSignin::Paste { attempt, url, opened: false },
                    Ok(AccountSigninPrompt::Code { attempt, verification_url, user_code, poll_interval }) => AccountSignin::Device {
                        attempt,
                        url: verification_url,
                        code: user_code,
                        interval: poll_interval.max(1) as f64,
                        poll_at: None,
                    },
                    Err(error) => AccountSignin::Failed(error),
                };
                step.schedule_poll(tx);
                // Browsers need a user gesture to open a new tab. Native Add can open the link directly.
                let open = !cfg!(target_arch = "wasm32") && slug != "antigravity" && matches!(step, AccountSignin::Paste { .. });
                self.modal = ActiveModal::AccountSignin { slug, step };
                if open { self.open_account_link(tx); }
            }
            BackendEvent::AccountSigninProgress(attempt, result) => {
                let ActiveModal::AccountSignin { step, .. } = &mut self.modal else { return };
                if step.attempt() != Some(&attempt) { return; }
                match result {
                    Ok(AccountSigninState::Done { result }) => {
                        let message = match result.outcome {
                            contracts::AccountSigninOutcome::Refreshed if !self.owner() => {
                                "Account refreshed"
                            }
                            _ => "Signed in",
                        };
                        self.confirm(message, tx);
                        self.send_cmd(BackendCmd::LoadProviders);
                        self.send_cmd(BackendCmd::LoadDefaultModel { force_refresh: true });
                        self.reload_usage();
                    }
                    Ok(AccountSigninState::Error { error }) | Err(error) => self.account_signin_failed(error),
                    Ok(AccountSigninState::Pending) => step.schedule_poll(tx),
                }
            }
            BackendEvent::ProvidersLoaded(list) => {
                if let Some(providers) = &list {
                    self.provider_icons.clear();
                    self.remember_provider_icons(providers.iter().map(|p| {
                        (p.slug.as_str(), p.icon.as_deref().unwrap_or(""))
                    }));
                }
                self.settings.providers_unavailable = list.is_none();
                self.settings.providers = list;
            }
            BackendEvent::SecretsLoaded(list) => {
                self.settings.secrets_unavailable = list.is_none();
                self.settings.secrets = list;
            }
            BackendEvent::SecretCreated(form, result) => {
                if let Ok(name) = &result {
                    self.revealed_secrets.remove(name);
                }
                if form == self.settings.form && self.settings.saving
                    && matches!(self.modal, ActiveModal::NewSecret { .. } | ActiveModal::SecretDetail { replacing: true, .. })
                {
                    self.settings.saving = false;
                    match result {
                        Ok(name) => self.finish_new_secret(name, tx),
                        Err(error) => self.settings.form_error = Some(error),
                    }
                }
            }
            BackendEvent::SecretReadFailed(name, error) => {
                if matches!(&self.modal, ActiveModal::SecretDetail { name: open, replacing: false } if *open == name) {
                    self.settings.form_error = Some(error);
                } else if !matches!(self.route, ActiveRoute::Settings(_)) {
                    self.banner_error = Some(error);
                }
            }
            BackendEvent::SecretRevealed { name, value, copy } => {
                if matches!(&self.modal, ActiveModal::SecretDetail { name: open, replacing: false } if *open == name) {
                    self.settings.form_error = None;
                }
                if copy {
                    tx.copy(value);
                    if matches!(self.modal, ActiveModal::SecretDetail { .. }) {
                        self.setting_result(Setting::CopySecret(name), Ok(()), tx);
                    }
                } else {
                    self.revealed_secrets.insert(name, value);
                }
            }
            BackendEvent::ModulesLoaded(result) => {
                match result {
                    Ok(list) => {
                        self.settings.modules_unavailable = list.is_none();
                        self.settings.modules = list;
                        tx.request_poll();
                    }
                    Err(error) => {
                        self.settings.modules_unavailable = self.settings.modules.is_none();
                        if self.route == ActiveRoute::Settings(SettingsPage::Modules) {
                            self.settings.page_error = Some(error);
                        }
                    }
                }
            }
            BackendEvent::ModuleAccountResolved(request, result) => {
                let form = &mut self.settings.module_form;
                if let Some((pending, field)) = &form.account_lookup
                    && *pending == request
                {
                    match result {
                        Ok(account) => {
                            form.values.insert(field.clone(), Some(ModuleValue::Text(account.id.clone())));
                            if let Some(accounts) = form.fields.iter_mut().find(|f| f.key == *field)
                                .and_then(|f| f.accounts.as_mut())
                            {
                                accounts.retain(|a| a.id != account.id);
                                accounts.push(account);
                            }
                        }
                        Err(error) => form.error = Some(error),
                    }
                    form.account_lookup = None;
                }
            }
            BackendEvent::ModuleSaved { form, name, list } => {
                self.settings.modules = Some(list);
                if form == self.settings.form && self.editing_module(&name) {
                    self.settings.module_form.saving = false;
                    self.confirm("Settings saved", tx);
                }
            }
            BackendEvent::ModuleSaveFailed { form, name, turning_on, error } => {
                if form.is_some_and(|id| id != self.settings.form) {
                    return;
                }
                if self.editing_module(&name) {
                    self.settings.module_form.saving = false;
                    self.settings.module_form.error = Some(error);
                } else if turning_on && matches!(self.modal, ActiveModal::None) {
                    self.open_module_settings(name, true);
                } else {
                    self.settings.page_error = Some(error);
                }
            }
            BackendEvent::McpLoaded(list) => {
                self.settings.mcp_unavailable = list.is_none();
                self.settings.mcp = list;
            }
            BackendEvent::McpCatalogLoaded(entries) => {
                self.settings.mcp_catalog = entries;
            }
            BackendEvent::McpTested { name, result } => {
                self.settings.mcp_testing.remove(&name);
                self.settings.mcp_tests.insert(name, result);
            }
            BackendEvent::Machines(result) => self.machines.loaded(result, tx),
            BackendEvent::ThisMachine { id, sharing, terminal, error } => {
                self.machines.local(id, sharing, terminal, error);
            }
            BackendEvent::MachineChange(result) => self.machines.changed(result),
            BackendEvent::DesktopVideoReady(id, pixels) => self.viewer_ready(id, pixels),
            BackendEvent::DesktopReply(id, name, machine, result) => {
                self.receive_viewer(id, name, machine, result, tx)
            }
            BackendEvent::DesktopsLoaded(generation, result) => {
                if generation != self.desktops.generation {
                    return;
                }
                self.desktops.loading = false;
                if !self.desktops_visible(tx) || !self.desktops.busy.is_empty() {
                    return;
                }
                let poll = match result {
                    Ok(data) => {
                        if data.active != self.desktops.active {
                            self.desktops.position = None;
                            self.desktops.previews.clear();
                            self.desktops.minimized = false;
                        }
                        self.desktops.active = data.active;
                        self.set_desktops(data.rows);
                        let shown = self.desktops.active.is_some() && self.desktop_preview_visible();
                        if shown && self.chat_running() {
                            0.5
                        } else if shown || self.chat_running() {
                            2.0
                        } else if self.desktops.session.is_some() && self.desktops.rows.is_empty() {
                            self.desktops.refresh_at = f64::INFINITY;
                            return;
                        } else {
                            5.0
                        }
                    }
                    Err(error) => {
                        self.desktops.previews.clear();
                        self.desktops.decoding = None;
                        self.desktops.active = None;
                        self.desktops.load_error = Some(error);
                        if self.desktops.session.is_none() {
                            self.load_modules();
                            5.0
                        } else {
                            15.0
                        }
                    }
                };
                self.desktops.refresh_at = tx.clock() + poll;
                tx.wake_at(self.desktops.refresh_at);
            }
            BackendEvent::DesktopActionDone { name, action, result } => {
                self.desktops.busy.remove(&name);
                if let Err(error) = result {
                    if action == DesktopAction::Create {
                        self.desktops.rows.retain(|row| row.name != name);
                    }
                    self.desktops.error = Some(error);
                }
                self.desktops.refresh_at = 0.0;
                tx.request_poll();
            }
            BackendEvent::EnvironmentsLoaded(data) => {
                self.settings.environments = data;
                self.settings.environments_loaded = true;
            }
            BackendEvent::CustomProviderSaved(form, result) => {
                if result.is_ok() {
                    self.send_cmd(BackendCmd::LoadDefaultModel { force_refresh: false });
                }
                if form != self.settings.custom_form || !matches!(self.modal, ActiveModal::CustomProvider { .. }) {
                    return;
                }
                self.settings.custom_saving = false;
                match result {
                    Ok(()) => self.confirm("Provider saved", tx),
                    Err(msg) => self.settings.custom_error = Some(msg),
                }
            }
            BackendEvent::ProviderIconLoaded(form, res) => {
                if form != self.settings.custom_form {
                    return;
                }
                self.settings.custom_icon_loading = false;
                match res {
                    Ok(png) => {
                        use base64::Engine;
                        self.settings.custom_icon = base64::engine::general_purpose::STANDARD.encode(&png);
                        self.settings.custom_icon_image = Some(self.image_cache.load(png));
                        self.settings.custom_error = None;
                    }
                    Err(msg) => self.settings.custom_error = Some(msg),
                }
            }
            BackendEvent::FormSaved(form, result) => {
                if self.settings.form != form || !self.settings.saving { return; }
                self.settings.saving = false;
                if let Err(error) = result {
                    self.settings.form_error = Some(error);
                } else if matches!(self.modal, ActiveModal::ProviderDetail { .. }) {
                    self.confirm("API key saved", tx);
                } else if matches!(self.modal, ActiveModal::EditPreset(_)) {
                    self.confirm("Preset saved", tx);
                }
            }
            BackendEvent::SettingChanged(setting, result) => {
                if let Setting::McpTool(name, tool) = &setting
                    && result.is_err()
                    && let Some(test) = self.settings.mcp_tests.get_mut(name)
                    && let Some(tool) = test.tools.iter_mut().find(|t| t.name == *tool)
                {
                    tool.on = !tool.on;
                }
                if setting == Setting::AddServer && result.is_ok() {
                    self.settings.mcp_custom_name = TextEdit::default();
                    self.settings.mcp_custom_url = TextEdit::default();
                    self.settings.mcp_custom_cmd = TextEdit::default();
                    self.settings.mcp_custom_token = TextEdit::default();
                }
                self.setting_result(setting, result, tx);
            }

            BackendEvent::PollRequests => self.refresh_requests(),
            BackendEvent::RequestCount(seq, count) => {
                if self.owner() && seq == self.requests.seq && let Some(n) = count {
                    self.requests.pending = n;
                }
            }
            BackendEvent::RequestsLoaded(seq, result) => {
                if !self.owner() || seq != self.requests.seq { return; }
                self.requests.sending = false;
                match result {
                    Ok(inbox) => {
                        self.requests.pending = inbox.pending;
                        self.requests.error = None;
                        let pending = |id: &String| inbox.items.iter().any(|r| r.id == *id && r.decision.is_none() && !r.expired);
                        self.requests.full_asks.retain(pending);
                        self.requests.history_details.retain(|id| inbox.items.iter().any(|r| r.id == *id));
                        if self.requests.responding.as_ref().is_some_and(|id| !pending(id)) {
                            self.save_current_draft();
                        }
                        self.requests.drafts.retain(|id, _| pending(id));
                        self.requests.items = Some(inbox.items);
                        if self.route == ActiveRoute::Requests && let Some(session) = inbox.reply_session {
                            self.open_session(session, tx);
                        }
                    }
                    Err(error) => {
                        self.requests.error = Some(error);
                    }
                }
            }
            BackendEvent::RequestConversation(seq, result) => {
                if self.owner() && seq == self.requests.conversation_seq {
                    self.requests.lines = Some(result.map(|r| r.lines).unwrap_or_default());
                }
            }
            // Docs events
            BackendEvent::DocsListLoaded(list) => {
                self.docs.loading_list = false;
                self.docs.list = Some(list);
            }
            BackendEvent::DocsSearchLoaded(res) => {
                self.docs.searching = false;
                self.docs.search_hits = res.results;
            }
            BackendEvent::DocContentLoaded(doc) => {
                self.docs.loading_doc = false;
                self.docs.active_doc_id = Some(doc.doc().doc_id.clone());
                self.docs.content = Some(doc);
            }

            BackendEvent::AppUpdate(update) => {
                // A delayed reset from a manual check must not clear a newer download.
                if update == AppUpdateState::Idle && self.app_update != AppUpdateState::UpToDate {
                    return;
                }
                if matches!(self.app_update, AppUpdateState::Installing { .. })
                    && let AppUpdateState::Error(ref msg) = update
                {
                    self.banner_error = Some(msg.clone());
                }
                self.app_update = update;
            }
            BackendEvent::QuitForUpdate => {
                self.save_session_state();
                tx.quit();
            }
            BackendEvent::ServerReleaseLoaded(release) => {
                match &release {
                    Some(rel) if rel.updating => {
                        self.server_release_error = None;
                        if self.running_server_update.is_none() {
                            self.running_server_update = Some(RunningServerUpdate {
                                from: rel.installed.clone().unwrap_or_default(),
                                to: rel.latest.clone(),
                            });
                        }
                    }
                    Some(rel) => {
                        self.running_server_update = None;
                        if !rel.available {
                            self.server_release_error = None;
                        }
                    }
                    None => {
                        self.running_server_update = None;
                        self.server_release_error = None;
                    }
                }
                self.server_release = release;
                if matches!(self.modal, ActiveModal::UpdateReady) && !self.any_update_ready() {
                    self.modal = ActiveModal::None;
                }
            }
            BackendEvent::ServerReleaseCheckStatus(status) => {
                self.server_release_check = status;
            }
            BackendEvent::ServerReleaseUpdateError(err) => {
                self.server_release_error = err;
            }

            BackendEvent::Error(msg) => {
                self.loading_session = false;
                self.loading_older = false;
                self.search_loading = false;
                self.settings.errors_loading = false;
                self.settings.timings_loading = false;
                self.settings.log_loading = false;
                self.docs.loading_list = false;
                self.docs.loading_doc = false;
                self.docs.searching = false;
                if matches!(self.route, ActiveRoute::Settings(_)) {
                    self.settings.page_error = Some(msg);
                } else {
                    self.banner_error = Some(msg);
                }
            }
        }
    }

    pub fn dictation_enabled(&self) -> bool {
        self.dictation
            .server
            .as_ref()
            .is_some_and(DictationState::is_active)
    }

    pub fn dictation_preparing(&self) -> bool {
        self.dictation
            .server
            .as_ref()
            .is_some_and(DictationState::is_preparing)
    }

    pub fn dictation_is_capturing(&self) -> bool {
        matches!(
            self.dictation.phase,
            DictationPhase::Starting | DictationPhase::Recording
        )
    }

    pub fn start_dictation(&mut self) {
        if self.dictation.phase != DictationPhase::Idle
            || !self.dictation_enabled()
            || self.dictation_preparing()
        {
            return;
        }
        self.banner_error = None;
        if self.demo_mode {
            self.dictation.phase = DictationPhase::Recording;
            self.dictation.elapsed_secs = 0;
            self.dictation.level = 0.45;
            return;
        }
        self.dictation.phase = DictationPhase::Starting;
        self.dictation.elapsed_secs = 0;
        self.dictation.level = 0.0;
        self.send_cmd(BackendCmd::StartDictation);
    }

    fn reset_dictation(&mut self) {
        self.dictation.phase = DictationPhase::Idle;
        self.dictation.elapsed_secs = 0;
        self.dictation.level = 0.0;
        self.dictation.pending = None;
    }

    pub fn cancel_dictation(&mut self) {
        if self.dictation.phase == DictationPhase::Idle {
            return;
        }
        self.reset_dictation();
        if !self.demo_mode {
            self.send_cmd(BackendCmd::CancelDictation);
        }
    }

    fn dictation_draft(&self) -> (String, Vec<String>, Option<ModelSelection>) {
        let files = self.attachments.iter().map(|file| file.key.clone()).collect();
        (self.composer_text(), files, self.new_chat_model.clone())
    }

    pub fn finish_dictation(&mut self, send: bool, tx: &mut Tx) {
        if self.dictation.phase != DictationPhase::Recording {
            return;
        }
        let Some(target) = self.composer_target() else {
            return;
        };
        self.dictation.pending = Some(PendingDictation {
            target,
            send: send.then(|| self.dictation_draft()),
        });
        self.dictation.phase = DictationPhase::Transcribing;
        self.dictation.level = 0.0;
        if self.demo_mode {
            self.complete_dictation("ship the rune dictation update", tx);
        } else {
            self.send_cmd(BackendCmd::FinishDictation);
        }
    }

    fn complete_dictation(&mut self, transcript: &str, tx: &mut Tx) {
        let pending = self.dictation.pending.take();
        self.reset_dictation();
        let Some(pending) = pending else {
            return;
        };
        if transcript.trim().is_empty() {
            self.banner_error = Some("No speech detected".into());
            return;
        }
        if self.composer_target().as_ref() != Some(&pending.target) {
            match pending.target {
                ComposerTarget::Request(id) => {
                    if let Some(draft) = self.requests.drafts.get_mut(&id) {
                        draft.text = append_transcript(&draft.text, transcript);
                    }
                }
                ComposerTarget::Chat(key) => {
                    let draft = self.drafts.entry(key).or_default();
                    *draft = append_transcript(draft, transcript);
                    self.store_drafts();
                }
            }
            return;
        }
        let next = append_transcript(&self.composer_text(), transcript);
        let send = pending.send.is_some_and(|draft| draft == self.dictation_draft())
            && !self.is_slash_command(next.trim());
        self.set_composer_text(next);
        if send {
            self.send_composer(tx);
        } else {
            self.composer.focused = true;
            tx.focus_when_shown(&self.composer_input_key(), false);
        }
    }

    pub fn update_dictation(&mut self, update: DictationUpdate) {
        self.banner_error = None;
        if self.demo_mode {
            if let Some(ref mut st) = self.dictation.server {
                if let Some(enabled) = update.enabled {
                    st.enabled = enabled;
                }
                if let Some(model) = update.model {
                    st.model = model;
                    st.status = DictationStatus::Ready;
                    st.error = None;
                }
                if update.prepare == Some(true) {
                    st.status = DictationStatus::Ready;
                    st.error = None;
                }
            }
            return;
        }
        self.send_cmd(BackendCmd::UpdateDictation { update });
    }

    /// Populates realistic fixture data for headless visual verification & interactive tests.
    pub fn load_demo_chat(&mut self, streaming: bool, light: bool) {
        self.demo_mode = true;
        self.sidebar_open = true;
        self.config.origin = Some(DEFAULT_ORIGIN.to_owned());
        self.config.theme = if light {
            ThemePref::Light
        } else {
            ThemePref::Dark
        };
        self.kit_theme = crate::theme::nako_theme(self.config.theme);
        self.screen = Screen::Main;
        self.connected = true;
        self.linked = true;
        self.sessions_loaded = true;
        self.me = Some(Me {
            signed_in: true,
            has_passkeys: true,
            connected: true,
            origin: Some(DEFAULT_ORIGIN.to_owned()),
            name: Some("Alex".into()),
            environments: Some(true),
            machine_load: Some(true),
            account_id: Some("default".into()),
            role: Some(contracts::PortalRole::Owner),
            attachments: None,
        });
        self.settings.name_input = TextEdit::new("Alex");
        self.agent = Some(AgentBuild {
            version: "0.4.12".into(),
            build: "0.4.12+345d3b3".into(),
            queued: None,
            retiring: None,
        });
        let now = chrono::Utc::now().timestamp() as f64;
        let grp = ChatGroup {
            id: "grp-rune".into(),
            name: "Rune Desktop".into(),
            color: "purple".into(),
            goal: Some("Native GPU desktop canary".into()),
            lead_session: Some("ses-rune-1".into()),
        };
        self.groups = vec![grp.clone()];
        self.group_overviews.insert(
            grp.id.clone(),
            GroupOverviewData {
                group: grp.clone(),
                lead_session: grp.lead_session.clone(),
                lead: Some(GroupThread {
                    id: "ses-rune-1".into(),
                    title: "Rune desktop canary port".into(),
                    status: if streaming {
                        GroupStatus::Working
                    } else {
                        GroupStatus::Idle
                    },
                    task_state: None,
                    reason: String::new(),
                    activity: "polishing native group dock".into(),
                    summary: String::new(),
                    last_active: now - 120.0,
                    started_at: now - 120.0,
                    message_count: 0,
                    pinned: false,
                    archived: false,
                    background: false,
                    is_lead: true,
                    prs: Vec::new(),
                    previews: Vec::new(),
                    branch: None,
                    links: Vec::new(),
                    parent: None,
                }),
                children: vec![GroupThread {
                    id: "ses-rune-2".into(),
                    title: "Verify tray & notifications".into(),
                    status: GroupStatus::NeedsYou,
                    task_state: None,
                    reason: String::new(),
                    activity: String::new(),
                    summary: "waiting for passkey check on windows".into(),
                    last_active: now - 900.0,
                    started_at: now - 900.0,
                    message_count: 0,
                    pinned: false,
                    archived: false,
                    background: false,
                    is_lead: false,
                    prs: Vec::new(),
                    previews: Vec::new(),
                    branch: None,
                    links: Vec::new(),
                    parent: None,
                }],
                now,
                read_only: false,
                counts: GroupCounts {
                    total: 2,
                    active: 2,
                    needs_you: 1,
                    ..Default::default()
                },
                child_counts: GroupCounts {
                    total: 1,
                    active: 1,
                    needs_you: 1,
                    ..Default::default()
                },
                threads: Vec::new(),
            },
        );
        self.mini_threads.insert(
            "ses-rune-2".into(),
            MiniThreadCache {
                messages: vec![
                    HistoryMessage::User {
                        text: "can you check tray notifications on windows?".into(),
                        row_id: Some(1),
                        timestamp: Some(now - 900.0),
                        images: None,
                        steered: None,
                        sender: None,
                        origin: None,
                    },
                    HistoryMessage::Assistant {
                        text: "ready for your check on windows toast notifications.".into(),
                        row_id: Some(2),
                        timestamp: Some(now - 880.0),
                        reasoning: None,
                        post: None,
                        ended: None,
                        label: None,
                    },
                ],
                refresh_from: Some(2),
                running: false,
                live: None,
                loaded: true,
                error: None,
            },
        );
        self.sessions = vec![
            SessionRow {
                id: "ses-inbox".into(),
                title: "Notifications".into(),
                started_at: now - 300.0,
                notifications: true,
                unread: true,
                ..Default::default()
            },
            SessionRow {
                id: "ses-pin-1".into(),
                title: "Daily ops & deploys".into(),
                started_at: now - 3600.0,
                pinned: true,
                finished: true,
                ..Default::default()
            },
            SessionRow {
                id: "ses-rune-1".into(),
                title: "Rune desktop canary port".into(),
                started_at: now - 120.0,
                status: if streaming {
                    Some(ChatStatus::Working)
                } else {
                    None
                },
                group: Some(grp.clone()),
                ..Default::default()
            },
            SessionRow {
                id: "ses-rune-2".into(),
                title: "Verify tray & notifications".into(),
                started_at: now - 900.0,
                status: Some(ChatStatus::NeedsYou),
                group: Some(grp),
                ..Default::default()
            },
            SessionRow {
                id: "ses-3".into(),
                title: "Fix WMS kit swap reconciliation".into(),
                started_at: now - 90_000.0,
                ..Default::default()
            },
            SessionRow {
                id: "ses-4".into(),
                title: "ERP Q4 margin tie-out".into(),
                started_at: now - 260_000.0,
                finished: true,
                ..Default::default()
            },
        ];
        self.default_model = Some(ModelChoice {
            provider: "anthropic".into(),
            model: "claude-opus-4-6".into(),
            preset_id: Some("preset-coding".into()),
            effort: Some("high".into()),
            speed: Some("fast".into()),
            providers: Some(vec![
                ModelProvider {
                    provider: "anthropic".into(),
                    label: "Anthropic".into(),
                    models: vec!["claude-opus-4-6".into(), "claude-sonnet-4-6".into()],
                    ..Default::default()
                },
                ModelProvider {
                    provider: "google".into(),
                    label: "Google".into(),
                    models: vec!["gemini-4-neon".into(), "gemini-3-flash".into()],
                    ..Default::default()
                },
            ]),
            ..Default::default()
        });
        self.model_picks = ModelPicks {
            presets: vec![
                ModelPreset {
                    id: "preset-coding".into(),
                    name: "Daily coding".into(),
                    icon: "*".into(),
                    instructions: None,
                    pick: ModelPresetPick {
                        provider: "anthropic".into(),
                        model: "claude-opus-4-6".into(),
                        effort: "high".into(),
                        speed: "fast".into(),
                    },
                },
                ModelPreset {
                    id: "preset-quick".into(),
                    name: "Quick replies".into(),
                    icon: String::new(),
                    instructions: None,
                    pick: ModelPresetPick {
                        provider: "google".into(),
                        model: "gemini-4-neon".into(),
                        effort: String::new(),
                        speed: "fast".into(),
                    },
                },
            ],
            favorites: Vec::new(),
        };
        self.commands = vec![
            CommandItem {
                name: "compact".into(),
                description: "Summarize older turns to free context".into(),
                skill: false,
            },
            CommandItem {
                name: "model".into(),
                description: "Inspect or switch the session model".into(),
                skill: false,
            },
            CommandItem {
                name: "writing-software".into(),
                description: "Five steps, small diffs".into(),
                skill: true,
            },
        ];
        self.settings.voice = Some(VoiceSettings {
            active: Some("voice-demo".into()),
            speed: 1.0,
            kinds: vec![],
            providers: vec![VoiceProviderInfo {
                id: "voice-demo".into(),
                kind: "elevenlabs".into(),
                secret: "ELEVENLABS_API_KEY".into(),
                model: "eleven_flash_v2_5".into(),
                voice: "demo-voice".into(),
                voice_name: "Aria".into(),
                has_key: Some(true),
            }],
        });
        self.settings.passkeys = vec![Passkey {
            id: "pk-1".into(),
            label: "Windows Desktop".into(),
            created_at: 1730000000.0,
            last_used_at: Some(1730000000.0),
            current: true,
        }];
        self.settings.passkeys_loaded = true;
        self.settings.secrets = Some(vec![
            SecretInfo {
                name: "GITHUB_TOKEN".into(),
                note: "read-only token for release lookups".into(),
                origin: "you".into(),
                created_at: now - 86400.0,
                updated_at: now - 86400.0,
            },
            SecretInfo {
                name: "OPENAI_API_KEY".into(),
                note: "fallback key for tools".into(),
                origin: "you".into(),
                created_at: now - 172_800.0,
                updated_at: now - 172_800.0,
            },
        ]);
        self.settings.providers = Some(vec![
            ProviderInfo {
                slug: "claude-subscription-directsdk-experimental".into(),
                label: "Claude Subscription".into(),
                kind: ProviderKind::Cli,
                connected: true,
                description: Some("Claude Pro / Max account".into()),
                command: None,
                source: None,
                env_var: None,
                env_vars: None,
                signup_url: None,
                login: None,
                accounts: Some(vec![ProviderAccount {
                    id: "claude-1".into(),
                    label: "Primary".into(),
                    email: "alex@example.com".into(),
                    plan: "Max".into(),
                    signed_in: true,
                    removable: Some(true),
                }]),
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
            ProviderInfo {
                slug: "openai-codex".into(),
                label: "ChatGPT or Codex Subscription".into(),
                kind: ProviderKind::Signin,
                connected: true,
                description: Some("GPT-5 and Codex account".into()),
                command: None,
                source: None,
                env_var: None,
                env_vars: None,
                signup_url: None,
                login: None,
                accounts: Some(vec![ProviderAccount {
                    id: "openai-1".into(),
                    label: "Work".into(),
                    email: "alex@work.example".into(),
                    plan: "Pro".into(),
                    signed_in: true,
                    removable: Some(true),
                }]),
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
            ProviderInfo {
                slug: "antigravity".into(),
                label: "Google Antigravity".into(),
                kind: ProviderKind::Signin,
                connected: true,
                description: Some("Gemini 4 Neon and Flash".into()),
                command: None,
                source: None,
                env_var: None,
                env_vars: None,
                signup_url: None,
                login: None,
                accounts: Some(vec![ProviderAccount {
                    id: "agy-1".into(),
                    label: "Personal".into(),
                    email: "alex@personal.example".into(),
                    plan: "Ultra".into(),
                    signed_in: true,
                    removable: Some(true),
                }]),
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
            ProviderInfo {
                slug: "openrouter".into(),
                label: "OpenRouter".into(),
                kind: ProviderKind::Key,
                connected: true,
                description: Some("Unified API key for open models".into()),
                command: None,
                source: Some("vault".into()),
                env_var: Some("OPENROUTER_API_KEY".into()),
                env_vars: None,
                signup_url: Some("https://openrouter.ai/keys".into()),
                login: None,
                accounts: None,
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
            ProviderInfo {
                slug: "elevenlabs".into(),
                label: "ElevenLabs".into(),
                kind: ProviderKind::Key,
                connected: false,
                description: Some("Voice synthesis API key".into()),
                command: None,
                source: None,
                env_var: Some("ELEVENLABS_API_KEY".into()),
                env_vars: None,
                signup_url: Some("https://elevenlabs.io".into()),
                login: None,
                accounts: None,
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
        ]);
        let reset_5h = (chrono::Utc::now() + chrono::Duration::hours(3)).to_rfc3339();
        let reset_wk = (chrono::Utc::now() + chrono::Duration::days(4)).to_rfc3339();
        self.settings.usage = Some(UsageData {
            providers: vec![
                UsageProvider {
                    provider: "claude-subscription-directsdk-experimental".into(),
                    label: "Claude".into(),
                    accounts: vec![UsageAccount {
                        label: "alex@example.com".into(),
                        note: None,
                        windows: vec![
                            UsageWindow {
                                label: "Current session".into(),
                                used_percent: 28.0,
                                resets_at: Some(reset_5h.clone()),
                                scope: None,
                            },
                            UsageWindow {
                                label: "Current week".into(),
                                used_percent: 46.0,
                                resets_at: Some(reset_wk.clone()),
                                scope: None,
                            },
                            UsageWindow {
                                label: "Current week".into(),
                                used_percent: 71.0,
                                resets_at: Some(reset_wk.clone()),
                                scope: Some("Fable".into()),
                            },
                        ],
                        credits: None,
                        resets: Some(UsageResets {
                            available: 2,
                            usable: true,
                            account: "demo@example.com".into(),
                            options: Some(vec![UsageResetOption {
                                id: "weekly".into(),
                                label: "Weekly reset".into(),
                                available: 2,
                                usable: true,
                                expires_at: None,
                            }]),
                        }),
                    }],
                },
                UsageProvider {
                    provider: "openai-codex".into(),
                    label: "ChatGPT / Codex".into(),
                    accounts: vec![UsageAccount {
                        label: "alex@work.example".into(),
                        note: None,
                        windows: vec![
                            UsageWindow {
                                label: "Current session".into(),
                                used_percent: 14.0,
                                resets_at: Some(reset_5h.clone()),
                                scope: None,
                            },
                            UsageWindow {
                                label: "Current week".into(),
                                used_percent: 22.0,
                                resets_at: Some(reset_wk.clone()),
                                scope: None,
                            },
                        ],
                        credits: Some(UsageCredits {
                            balance: 12345.67,
                            in_use: false,
                        }),
                        resets: None,
                    }],
                },
                UsageProvider {
                    provider: "antigravity".into(),
                    label: "Google Antigravity".into(),
                    accounts: vec![UsageAccount {
                        label: "alex@personal.example".into(),
                        note: None,
                        windows: vec![
                            UsageWindow {
                                label: "Current session".into(),
                                used_percent: 19.0,
                                resets_at: Some(reset_5h),
                                scope: None,
                            },
                            UsageWindow {
                                label: "Current week".into(),
                                used_percent: 35.0,
                                resets_at: Some(reset_wk),
                                scope: None,
                            },
                        ],
                        credits: None,
                        resets: None,
                    }],
                },
            ],
        });
        self.settings.log_rows = vec![
            GatewayLogRow {
                key: "log-1".into(),
                platform: "slack".into(),
                channel: "C01DEMO".into(),
                channel_name: Some("#demo-project".into()),
                message_id: "1700001000.001".into(),
                user_name: Some("jules".into()),
                nako: false,
                text: "can nako check why demo#42 failed ci?".into(),
                at: now - 420.0,
                outcome: Some("answered".into()),
                session: Some("ses-3".into()),
                ..Default::default()
            },
            GatewayLogRow {
                key: "log-2".into(),
                platform: "discord".into(),
                channel: "D01DM".into(),
                channel_name: Some("DM · robin".into()),
                message_id: "1700000500.002".into(),
                user_name: Some("robin".into()),
                nako: false,
                text: "desktop rune canary looks way cleaner".into(),
                at: now - 1100.0,
                outcome: Some("answered".into()),
                session: Some("ses-rune-1".into()),
                ..Default::default()
            },
            GatewayLogRow {
                key: "log-3".into(),
                platform: "portal".into(),
                channel: "portal".into(),
                channel_name: Some("Portal".into()),
                message_id: "1699999900.003".into(),
                user_name: Some("Alex".into()),
                nako: false,
                text: "port the nako desktop ui onto rune".into(),
                at: now - 1800.0,
                outcome: Some("answered".into()),
                session: Some("ses-rune-1".into()),
                ..Default::default()
            },
        ];
        self.settings.timings = vec![TurnTimingRow {
            id: 42,
            session: "ses-rune-1".into(),
            title: Some("Rune desktop canary port".into()),
            source: "portal".into(),
            at: now - 90.0,
            ms: 4820.0,
            model: Some("claude-opus-4-6".into()),
            rounds: 3,
            outcome: "ok".into(),
            phases: HashMap::new(),
        }];
        self.settings.timeline = Some(TurnTimeline {
            id: 42,
            session: "ses-rune-1".into(),
            title: Some("Rune desktop canary port".into()),
            at: now - 90.0,
            ms: 4820.0,
            model: Some("claude-opus-4-6".into()),
            rounds: 3,
            outcome: "ok".into(),
            error: None,
            steps: vec![
                TurnStep {
                    round: 1,
                    phase: "model".into(),
                    start: 0.0,
                    ms: 1420.0,
                    tool: None,
                    waiting_on: None,
                    failed: Some(false),
                    error: None,
                },
                TurnStep {
                    round: 1,
                    phase: "tool".into(),
                    start: 1420.0,
                    ms: 1980.0,
                    tool: Some("run_command".into()),
                    waiting_on: None,
                    failed: Some(false),
                    error: None,
                },
                TurnStep {
                    round: 2,
                    phase: "model".into(),
                    start: 3400.0,
                    ms: 1420.0,
                    tool: None,
                    waiting_on: None,
                    failed: Some(false),
                    error: None,
                },
            ],
        });
        self.settings.errors = vec![AgentErrorRow {
            id: 7,
            session: "ses-3".into(),
            title: Some("Fix WMS kit swap reconciliation".into()),
            source: "portal".into(),
            at: now - 3600.0,
            tool: Some("run_command".into()),
            kind: "tool_error".into(),
            detail: "exit status 1: cargo clippy failed on unused import".into(),
        }];
        self.set_desktops(vec![
            DesktopInfo {
                name: "orders".into(),
                state: DesktopState::Running,
                since: Some(now - 12.0 * 60.0),
                viewer: "https://orders.example.test/".into(),
                cdp: String::new(),
                owner: None,
                instance: None,
                owner_chat: None,
                task: Some("Daily order check".into()),
                stack: None,
                preview: None,
            },
            DesktopInfo {
                name: "checkout".into(),
                state: DesktopState::Running,
                since: Some(now - 7.0 * 60.0),
                viewer: "https://checkout.example.test/".into(),
                cdp: String::new(),
                owner: None,
                instance: None,
                owner_chat: None,
                task: None,
                stack: Some("shop-pr-42".into()),
                preview: None,
            },
            DesktopInfo {
                name: "build-check".into(),
                state: DesktopState::Running,
                since: Some(now - 3.0 * 60.0),
                viewer: "https://build-check.example.test/".into(),
                cdp: String::new(),
                owner: None,
                instance: None,
                owner_chat: Some("ses-3".into()),
                task: None,
                stack: None,
                preview: None,
            },
            DesktopInfo {
                name: "reports".into(),
                state: DesktopState::Stopped,
                since: None,
                viewer: "https://reports.example.test/".into(),
                cdp: String::new(),
                owner: None,
                instance: None,
                owner_chat: None,
                task: Some("Weekly reports".into()),
                stack: None,
                preview: None,
            },
        ]);
        self.settings.environments_loaded = true;
        let demo_models = vec![
            DictationModel {
                id: "parakeet-tdt-0.6b-v2-int8".into(),
                name: "Parakeet TDT v2 (English)".into(),
                installed: true,
                verified: true,
                download_bytes: 670_000_000,
                languages: vec!["en".into()],
                supports_language_detection: false,
            },
            DictationModel {
                id: "whisper-large-v3-turbo".into(),
                name: "Whisper Large v3 Turbo".into(),
                installed: false,
                verified: false,
                download_bytes: 1_620_000_000,
                languages: vec!["en".into(), "ja".into(), "es".into()],
                supports_language_detection: true,
            },
        ];
        self.dictation = DictationUiState {
            server: Some(DictationState {
                available: true,
                enabled: true,
                model: "parakeet-tdt-0.6b-v2-int8".into(),
                language: "en".into(),
                status: DictationStatus::Ready,
                progress: None,
                error: None,
                models: Some(demo_models.clone()),
            }),
            models: demo_models,
            ..Default::default()
        };
        self.settings.modules = Some(vec![ModuleInfo {
            name: "desktops".into(),
            title: "Desktops".into(),
            enabled: true,
            error: None,
            fields: Vec::new(),
            settings: HashMap::new(),
        }, ModuleInfo {
            name: "review".into(),
            title: "Pull request reviews".into(),
            enabled: true,
            error: None,
            fields: [
                ("webhook_secret", "Webhook secret", ModuleFieldKind::Secret),
                ("preset", "Preset", ModuleFieldKind::Preset),
                ("repos", "Only these repos", ModuleFieldKind::List),
                ("mention", "Tag that asks for a review", ModuleFieldKind::Text),
                ("slack_replies", "Read Slack replies", ModuleFieldKind::Switch),
                ("max_age_days", "Stop watching after (days)", ModuleFieldKind::Number),
                ("brief", "Review brief", ModuleFieldKind::Longtext),
            ]
            .map(|(key, label, kind)| ModuleField {
                key: key.into(),
                label: label.into(),
                kind,
                setup_prompt: None,
                destinations: None,
                accounts: None,
            })
            .to_vec(),
            settings: HashMap::from([
                ("webhook_secret".into(), Some(ModuleValue::Text("GITHUB_TOKEN".into()))),
                ("preset".into(), Some(ModuleValue::Text("preset-coding".into()))),
                ("repos".into(), Some(ModuleValue::List(vec!["example/app".into(), "example/site".into()]))),
                ("mention".into(), Some(ModuleValue::Text("@reviewer".into()))),
                ("slack_replies".into(), Some(ModuleValue::Flag(true))),
                ("max_age_days".into(), Some(ModuleValue::Number(60.0))),
                ("brief".into(), Some(ModuleValue::Text("Review {repo}#{number} by {author} and post one review on GitHub.".into()))),
            ]),
        }]);
        self.settings.mcp = Some(McpList {
            codex: false,
            servers: vec![crate::model::McpServer {
                name: "nako".into(),
                url: "http://127.0.0.1:4100/mcp".into(),
                command: String::new(),
                args: Vec::new(),
                env: Vec::new(),
                auth: crate::model::McpAuth::None,
                enabled: true,
                plugin: String::new(),
                status: crate::model::McpStatus::Connected,
                error: String::new(),
                signed_in: true,
                picked: false,
                codex: String::new(),
                installing: false,
            }],
        });
        self.route = ActiveRoute::Chat("ses-rune-1".into());
        self.last_chat_route = Some("ses-rune-1".into());
        self.current = Some(OpenSession {
            session: "ses-rune-1".into(),
            title: "Rune desktop canary port".into(),
            running: streaming,
            messages: vec![
                HistoryMessage::User {
                    text: "port the nako desktop ui onto rune so i can test it against portal.nako.bot".into(),
                    row_id: Some(1),
                    timestamp: Some(now - 120.0),
                    images: None,
                    steered: None,
                    sender: None,
                    origin: None,
                },
                HistoryMessage::Tool {
                    name: "read_file".into(),
                    context: Some("clients/core/backend.rs".into()),
                    tool_call_id: Some("tc-1".into()),
                    row_id: Some(2),
                },
                HistoryMessage::Tool {
                    name: "run_command".into(),
                    context: Some("cargo check --manifest-path clients/Cargo.toml".into()),
                    tool_call_id: Some("tc-2".into()),
                    row_id: Some(3),
                },
                HistoryMessage::Assistant {
                    text: if streaming {
                        "built the native rust client in `clients` against the existing portal apis and websocket stream.".into()
                    } else {
                        "built the native rust client in `clients` against the existing portal apis and websocket stream.\n\n| layer | web portal | rune client |\n| --- | --- | --- |\n| renderer | browser + react | native gpu (wgpu / metal / d3d12) |\n| markdown | streamdown | rune-kit streaming markdown |\n| auth | passkeys | loopback pkce |\n\n```rust\nlet kit = theme::nako_kit(dark);\nMarkdown::new(&msg.text).selectable(true).build(&kit)\n```".into()
                    },
                    timestamp: Some(now - 60.0),
                    reasoning: Some("checked portal api routes, csrf origin rules, and rune-kit streaming markdown.".into()),
                    post: None,
                    ended: None,
                    label: None,
                    row_id: Some(4),
                },
            ],
            requests: if streaming {
                vec![PortalRequest::Approval {
                    id: "req-1".into(),
                    answerable: true,
                    params: ApprovalParams {
                        description: Some("Build release binary for desktop testing".into()),
                        command: Some("cargo build --release".into()),
                        choices: vec!["once".into(), "session".into(), "deny".into()],
                    },
                }]
            } else {
                Vec::new()
            },
            ..Default::default()
        });
        if streaming {
            self.live = Live {
                tools: vec![
                    LiveTool {
                        id: "lt-1".into(),
                        name: "cargo_test".into(),
                        context: "clients".into(),
                        state: ToolState::Done,
                    },
                    LiveTool {
                        id: "lt-2".into(),
                        name: "render_snapshot".into(),
                        context: "chat-dark.png".into(),
                        state: ToolState::Running,
                    },
                ],
                messages: vec![LiveMessage {
                    id: "lm-1".into(),
                    text: "verifying live websocket streaming and headless snapshots now...".into(),
                    after: Some(2),
                }],
            };
        }
    }

    pub fn load_demo_settings(&mut self, page: SettingsPage) {
        self.load_demo_chat(false, false);
        self.route = ActiveRoute::Settings(page);
        self.settings_mobile_detail = true;
    }

    pub fn load_demo_dictation_recording(&mut self) {
        self.load_demo_chat(false, false);
        self.dictation.phase = DictationPhase::Recording;
        self.dictation.elapsed_secs = 14;
        self.dictation.level = 0.68;
    }

    pub fn load_demo_docs(&mut self) {
        self.load_demo_chat(false, false);
        self.route = ActiveRoute::Docs;
        let doc = crate::model::DocSummary {
            doc_id: "doc-erp".into(),
            name: "ERP MCP Documentation".into(),
            doc_type: "doc".into(),
            folder_path: "Finance / ERP".into(),
            modified_time: "2026-12-07T18:00:00Z".into(),
            last_synced_at: "2026-12-07T20:00:00Z".into(),
            remotes: vec![],
        };
        self.docs.list = Some(DocsListResponse {
            initialized: true,
            docs: vec![doc.clone()],
            synced_at: Some("2026-12-07T20:00:00Z".into()),
            healthy: true,
            sync_error: String::new(),
        });
        self.docs.active_doc_id = Some(doc.doc_id.clone());
        self.docs.content = Some(DocContentResponse::Markdown {
            doc,
            markdown: "# ERP MCP Documentation\n\nAll ledger checks run read-only first.\n\n- Use Snowflake for historical reads\n- Keep the root guide lean".into(),
        });
    }

    pub fn load_demo_lightbox(&mut self, gallery: bool) {
        self.load_demo_chat(false, false);
        let first_url = crate::backend::file_api_url("ses-demo-1", "demo-shot-1.png", None);
        let second_url = crate::backend::file_api_url("ses-demo-1", "demo-shot-2.png", None);
        let third_url = crate::backend::file_api_url("ses-demo-1", "demo-shot-3.png", None);
        let icon_bytes: Arc<[u8]> = Arc::from(&include_bytes!("../icons/icon.png")[..]);
        let avatar_bytes: Arc<[u8]> = Arc::from(NAKO_AVATAR_PNG);
        self.fetched_image_bytes
            .insert(first_url.clone(), Arc::clone(&avatar_bytes));
        self.fetched_images.insert(
            first_url.clone(),
            self.image_cache.load(Arc::clone(&avatar_bytes)),
        );
        self.fetched_image_bytes
            .insert(second_url.clone(), Arc::clone(&icon_bytes));
        self.fetched_images.insert(
            second_url.clone(),
            self.image_cache.load(Arc::clone(&icon_bytes)),
        );
        self.fetched_image_bytes
            .insert(third_url.clone(), Arc::clone(&avatar_bytes));
        self.fetched_images
            .insert(third_url.clone(), self.image_cache.load(avatar_bytes));
        let (items, index) = if gallery {
            (
                vec![
                    LightboxItem {
                        url: first_url,
                        name: "demo-shot-1.png".to_owned(),
                    },
                    LightboxItem {
                        url: second_url,
                        name: "demo-shot-2.png".to_owned(),
                    },
                    LightboxItem {
                        url: third_url,
                        name: "demo-shot-3.png".to_owned(),
                    },
                ],
                1,
            )
        } else {
            (
                vec![LightboxItem {
                    url: second_url,
                    name: "demo-shot-2.png".to_owned(),
                }],
                0,
            )
        };
        self.lightbox.reset();
        self.modal = ActiveModal::Lightbox { items, index };
    }

    pub fn load_demo_connect(&mut self) {
        self.demo_mode = true;
        self.config.theme = ThemePref::Dark;
        self.kit_theme = crate::theme::nako_theme(ThemePref::Dark);
        self.screen = Screen::Connect;
        self.origin_input = TextEdit::new(DEFAULT_ORIGIN);
    }
}

pub fn short_model_name(raw: &str) -> String {
    raw.rsplit('/').next().unwrap_or(raw).to_owned()
}

pub fn valid_desktop_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=31).contains(&bytes.len())
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
fn save_pasted_png(png: &[u8]) -> std::io::Result<PathBuf> {
    static NEXT_PASTE_ID: AtomicU64 = AtomicU64::new(1);
    let dir = std::env::temp_dir().join("nako-desktop-rune-paste");
    std::fs::create_dir_all(&dir)?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = NEXT_PASTE_ID.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("pasted-image-{ts}-{seq}.png"));
    std::fs::write(&path, png)?;
    Ok(path)
}
