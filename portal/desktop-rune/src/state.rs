use crate::backend::{BackendBridge, BackendCmd, BackendEvent, file_api_url};
use crate::config::{AppConfig, DEFAULT_ORIGIN, ThemePref, normalize_origin};
use crate::model::{
    AgentBuild, AgentErrorRow, ArchivedSession, BackgroundProcess, ChatGroup, CommandItem,
    CommandNote, DesktopInfo, DocContentResponse, DocSearchHit, DocsListResponse, EnvironmentsData,
    GatewayLogRow, HistoryMessage, Live, LiveMessage, LiveTool, McpCatalogEntry, McpList,
    McpTestResult, Me, ModelChoice, ModelFavorite, ModelPicks, ModelPreset, ModelPresetPick,
    ModelProvider, ModelSelection, OpenSession, Passkey, PortalRequest, ProfilesState,
    ProviderInfo, SearchHit, SecretInfo, SessionRow, TurnTimeline, TurnTimingRow, UsageData,
    VoiceSettings, is_image_path, model_provider_key,
};
use rune::{Image, ImageCache, TextEdit, Tx};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

pub const NAKO_AVATAR_PNG: &[u8] = include_bytes!("../assets/nako.png");

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Screen {
    Connect,
    SignIn,
    Main,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsPage {
    General,
    Notifications,
    Account,
    Models,
    Errors,
    Performance,
    Usage,
    Logs,
    Providers,
    Secrets,
    Mcp,
    Desktops,
    Environments,
}

impl SettingsPage {
    pub fn label(self) -> &'static str {
        match self {
            Self::General => "General",
            Self::Notifications => "Notifications",
            Self::Account => "Account",
            Self::Models => "Models",
            Self::Errors => "Errors",
            Self::Performance => "Performance",
            Self::Usage => "Usage",
            Self::Logs => "Logs",
            Self::Providers => "Providers",
            Self::Secrets => "Secrets",
            Self::Mcp => "MCP servers",
            Self::Desktops => "Desktops",
            Self::Environments => "Environments",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ActiveRoute {
    NewChat,
    Chat(String),
    Settings(SettingsPage),
    Docs,
}

#[derive(Clone, Debug)]
pub struct PendingAttachment {
    pub path: PathBuf,
    pub name: String,
}

#[derive(Clone, Debug)]
pub struct ModelConfirmState {
    pub session_id: String,
    pub pick: ModelSelection,
    pub confirmation: String,
    pub message: String,
}

#[derive(Default)]
pub struct SettingsState {
    pub notice: Option<String>,
    // General
    pub name_input: TextEdit,
    // Account
    pub passkeys: Vec<Passkey>,
    pub passkeys_loaded: bool,
    // Nako / Models
    pub signoff_on: bool,
    pub profiles: Option<ProfilesState>,
    pub slack_judge: Option<ModelChoice>,
    pub voice: Option<VoiceSettings>,
    pub default_model_picker_open: bool,
    pub default_model_filter: TextEdit,
    pub slack_judge_picker_open: bool,
    // Preset editor modal
    pub editing_preset: Option<ModelPreset>,
    pub preset_name_input: TextEdit,
    pub preset_icon_input: TextEdit,
    pub preset_model_filter: TextEdit,
    pub preset_instructions_input: TextEdit,
    // Errors
    pub errors: Vec<AgentErrorRow>,
    pub errors_before: Option<i64>,
    pub errors_shell: bool,
    pub errors_loading: bool,
    // Performance
    pub timings: Vec<TurnTimingRow>,
    pub timings_before: Option<i64>,
    pub timings_loading: bool,
    pub timeline: Option<TurnTimeline>,
    // Usage
    pub usage: Option<UsageData>,
    pub usage_unavailable: bool,
    pub usage_loading: bool,
    // Gateway Logs
    pub log_rows: Vec<GatewayLogRow>,
    pub log_before: Option<i64>,
    pub log_loading: bool,
    pub log_platform: String,
    pub log_kind: String,
    pub log_text: TextEdit,
    pub log_to_nako: bool,
    pub log_selected_key: Option<String>,
    // Providers
    pub providers: Option<Vec<ProviderInfo>>,
    pub providers_unavailable: bool,
    pub provider_key_slug: Option<String>,
    pub provider_key_input: TextEdit,
    // Secrets
    pub secrets: Option<Vec<SecretInfo>>,
    pub secrets_unavailable: bool,
    pub secrets_filter: TextEdit,
    pub selected_secret: Option<String>,
    pub secret_replace_mode: bool,
    pub secret_replace_input: TextEdit,
    pub new_secret_open: bool,
    pub new_secret_name: TextEdit,
    pub new_secret_note: TextEdit,
    pub new_secret_value: TextEdit,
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
    // Desktops
    pub desktops: Vec<DesktopInfo>,
    pub desktops_loaded: bool,
    // Environments
    pub environments: Option<EnvironmentsData>,
    pub environments_loaded: bool,
}

#[derive(Default)]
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
}

pub struct AppState {
    pub config: AppConfig,
    pub screen: Screen,
    pub route: ActiveRoute,
    pub last_chat_route: Option<String>,
    pub backend: Option<Arc<BackendBridge>>,

    // Connection / auth state
    pub origin_input: TextEdit,
    pub me: Option<Me>,
    pub connected: bool,
    pub linked: bool,
    pub agent: Option<AgentBuild>,
    pub signing_in: bool,
    pub auth_error: Option<String>,
    pub banner_error: Option<String>,

    // Sidebar state
    pub sidebar_open: bool,
    pub sessions: Vec<SessionRow>,
    pub archived_sessions: Vec<ArchivedSession>,
    pub sessions_loaded: bool,
    pub groups: Vec<ChatGroup>,
    pub folded_groups: HashSet<String>,
    pub actions_menu_session: Option<String>,
    pub group_menu_id: Option<String>,

    // Open chat state
    pub current: Option<OpenSession>,
    pub loading_session: bool,
    pub loading_older: bool,
    pub live: Live,
    pub command_notes: HashMap<String, Vec<CommandNote>>,
    pub expanded_tools: HashSet<String>,
    pub expanded_reasoning: HashSet<String>,
    pub expanded_system: HashSet<String>,
    pub clarify_answers: HashMap<String, HashMap<String, TextEdit>>,
    pub revealed_secrets: HashMap<String, String>,
    pub processes: Vec<BackgroundProcess>,
    pub processes_open: bool,
    pub process_log: Option<(String, String)>,

    // In-chat Find (Ctrl/Cmd+F)
    pub chat_find_open: bool,
    pub chat_find_input: TextEdit,
    pub chat_find_idx: usize,

    // Composer state
    pub composer: TextEdit,
    pub composer_menu_idx: usize,
    pub drafts: HashMap<String, String>,
    pub attachments: Vec<PendingAttachment>,
    pub drop_hover: bool,
    pub commands: Vec<CommandItem>,
    pub default_model: Option<ModelChoice>,
    pub session_models: HashMap<String, ModelChoice>,
    pub model_picks: ModelPicks,
    pub new_chat_model: Option<ModelSelection>,
    pub model_picker_open: bool,
    pub model_filter: TextEdit,
    pub effort_popover_open: bool,
    pub speed_popover_open: bool,
    pub model_confirm: Option<ModelConfirmState>,
    pub secret_dock_input: TextEdit,
    pub secret_dock_revealed: bool,
    pub next_client_id: u64,

    // Dialogs & overlays
    pub search_open: bool,
    pub search_input: TextEdit,
    pub search_hits: Vec<SearchHit>,
    pub search_loading: bool,
    pub rename_target: Option<String>,
    pub rename_input: TextEdit,
    pub group_picker_session: Option<String>,
    pub group_picker_input: TextEdit,
    pub group_rename_id: Option<String>,
    pub group_rename_input: TextEdit,
    pub lightbox_url: Option<String>,

    // Settings & Docs
    pub settings: SettingsState,
    pub docs: DocsState,

    // Images (bundled avatar + fetched authenticated chat media)
    pub image_cache: ImageCache,
    pub avatar_image: Image,
    pub fetched_images: HashMap<String, Image>,
    pub inflight_images: HashSet<String>,
    pub demo_mode: bool,
}

impl AppState {
    pub fn new(waker: Arc<dyn Fn() + Send + Sync>) -> Self {
        let config = AppConfig::load();
        let initial_origin = config
            .origin
            .clone()
            .unwrap_or_else(|| DEFAULT_ORIGIN.to_owned());
        let origin_input = TextEdit::new(initial_origin);

        let image_cache = ImageCache::new(waker);
        let avatar_image = image_cache.load(Arc::<[u8]>::from(NAKO_AVATAR_PNG));

        let screen = if config.origin.is_some() && config.cookie.is_some() {
            Screen::Main
        } else if config.origin.is_some() {
            Screen::SignIn
        } else {
            Screen::Connect
        };

        Self {
            sidebar_open: config.sidebar_open,
            config,
            screen,
            route: ActiveRoute::NewChat,
            last_chat_route: None,
            backend: None,
            origin_input,
            me: None,
            connected: false,
            linked: false,
            agent: None,
            signing_in: false,
            auth_error: None,
            banner_error: None,
            sessions: Vec::new(),
            archived_sessions: Vec::new(),
            sessions_loaded: false,
            groups: Vec::new(),
            folded_groups: HashSet::new(),
            actions_menu_session: None,
            group_menu_id: None,
            current: None,
            loading_session: false,
            loading_older: false,
            live: Live::default(),
            command_notes: HashMap::new(),
            expanded_tools: HashSet::new(),
            expanded_reasoning: HashSet::new(),
            expanded_system: HashSet::new(),
            clarify_answers: HashMap::new(),
            revealed_secrets: HashMap::new(),
            processes: Vec::new(),
            processes_open: false,
            process_log: None,
            chat_find_open: false,
            chat_find_input: TextEdit::default(),
            chat_find_idx: 0,
            composer: TextEdit::default(),
            composer_menu_idx: 0,
            drafts: HashMap::new(),
            attachments: Vec::new(),
            drop_hover: false,
            commands: Vec::new(),
            default_model: None,
            session_models: HashMap::new(),
            model_picks: ModelPicks::default(),
            new_chat_model: None,
            model_picker_open: false,
            model_filter: TextEdit::default(),
            effort_popover_open: false,
            speed_popover_open: false,
            model_confirm: None,
            secret_dock_input: TextEdit::default(),
            secret_dock_revealed: false,
            next_client_id: 1,
            search_open: false,
            search_input: TextEdit::default(),
            search_hits: Vec::new(),
            search_loading: false,
            rename_target: None,
            rename_input: TextEdit::default(),
            group_picker_session: None,
            group_picker_input: TextEdit::default(),
            group_rename_id: None,
            group_rename_input: TextEdit::default(),
            lightbox_url: None,
            settings: SettingsState {
                signoff_on: true,
                ..SettingsState::default()
            },
            docs: DocsState::default(),
            image_cache,
            avatar_image,
            fetched_images: HashMap::new(),
            inflight_images: HashSet::new(),
            demo_mode: false,
        }
    }

    pub fn attach_backend(&mut self, bridge: Arc<BackendBridge>) {
        self.backend = Some(bridge);
        if !self.demo_mode
            && let Some(origin) = self.config.origin.clone()
            && self.config.cookie.is_some()
        {
            self.send_cmd(BackendCmd::Connect {
                origin,
                cookie: self.config.cookie.clone(),
            });
        }
    }

    pub fn send_cmd(&self, cmd: BackendCmd) {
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

    pub fn is_dark(&self, system_dark: bool) -> bool {
        self.config.theme.is_dark(system_dark)
    }

    pub fn set_theme(&mut self, pref: ThemePref) {
        self.config.theme = pref;
        if !self.demo_mode {
            self.config.save();
        }
    }

    pub fn set_notifications(&mut self, enabled: bool) {
        self.config.notifications = enabled;
        if !self.demo_mode {
            self.config.save();
        }
    }

    pub fn toggle_sidebar(&mut self) {
        self.sidebar_open = !self.sidebar_open;
        self.config.sidebar_open = self.sidebar_open;
        if !self.demo_mode {
            self.config.save();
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

    pub fn change_server(&mut self) {
        self.signing_in = false;
        self.send_cmd(BackendCmd::CancelSignIn);
        self.screen = Screen::Connect;
    }

    pub fn sign_out(&mut self) {
        self.config.cookie = None;
        self.config.save();
        self.sessions.clear();
        self.current = None;
        self.me = None;
        self.linked = false;
        self.connected = false;
        self.screen = Screen::SignIn;
        self.send_cmd(BackendCmd::SignOut);
    }

    pub fn close_popovers(&mut self) {
        self.actions_menu_session = None;
        self.group_menu_id = None;
        self.model_picker_open = false;
        self.effort_popover_open = false;
        self.speed_popover_open = false;
        self.processes_open = false;
        self.settings.default_model_picker_open = false;
        self.settings.slack_judge_picker_open = false;
    }

    pub fn open_new_chat(&mut self, tx: &mut Tx) {
        self.save_current_draft();
        self.route = ActiveRoute::NewChat;
        self.current = None;
        self.live = Live::default();
        self.loading_session = false;
        self.chat_find_open = false;
        self.processes.clear();
        self.close_popovers();
        self.restore_draft("new");
        self.send_cmd(BackendCmd::Watch {
            session: None,
            looking: true,
        });
        tx.set_title("Nako");
        tx.focus_when_shown("composer-input", false);
    }

    pub fn open_session(&mut self, id: String, tx: &mut Tx) {
        if matches!(&self.route, ActiveRoute::Chat(cur) if cur == &id) && self.current.is_some() {
            return;
        }
        self.save_current_draft();
        self.route = ActiveRoute::Chat(id.clone());
        self.last_chat_route = Some(id.clone());
        self.loading_session = !self.demo_mode;
        self.loading_older = false;
        self.live = Live::default();
        self.chat_find_open = false;
        self.processes.clear();
        self.process_log = None;
        self.secret_dock_input = TextEdit::default();
        self.secret_dock_revealed = false;
        self.close_popovers();
        self.restore_draft(&id);

        if let Some(row) = self.sessions.iter_mut().find(|r| r.id == id) {
            row.finished = Some(false);
            row.unread = Some(false);
            tx.set_title(format!("{} - Nako", row.title));
        }

        if !self.demo_mode {
            self.send_cmd(BackendCmd::Watch {
                session: Some(id.clone()),
                looking: true,
            });
            self.send_cmd(BackendCmd::LoadSession { id, refresh: false });
        }
    }

    pub fn open_settings(&mut self, page: SettingsPage, tx: &mut Tx) {
        if let ActiveRoute::Chat(ref id) = self.route {
            self.last_chat_route = Some(id.clone());
        }
        self.save_current_draft();
        self.route = ActiveRoute::Settings(page);
        self.settings.notice = None;
        self.close_popovers();
        tx.set_title(format!("Settings · {} - Nako", page.label()));
        if !self.demo_mode {
            self.load_settings_page(page);
        }
    }

    pub fn open_docs(&mut self, tx: &mut Tx) {
        if let ActiveRoute::Chat(ref id) = self.route {
            self.last_chat_route = Some(id.clone());
        }
        self.save_current_draft();
        self.route = ActiveRoute::Docs;
        self.close_popovers();
        tx.set_title("Docs - Nako");
        if !self.demo_mode && self.docs.list.is_none() && !self.docs.loading_list {
            self.docs.loading_list = true;
            self.send_cmd(BackendCmd::LoadDocsList);
        }
    }

    pub fn back_from_page(&mut self, tx: &mut Tx) {
        if let Some(id) = self.last_chat_route.clone() {
            self.open_session(id, tx);
        } else {
            self.open_new_chat(tx);
        }
    }

    pub fn load_settings_page(&mut self, page: SettingsPage) {
        match page {
            SettingsPage::General => {
                let name = self
                    .me
                    .as_ref()
                    .and_then(|m| m.name.clone())
                    .unwrap_or_default();
                self.settings.name_input = TextEdit::new(name);
            }
            SettingsPage::Notifications => {}
            SettingsPage::Account => {
                self.send_cmd(BackendCmd::LoadPasskeys);
            }
            SettingsPage::Models => {
                self.send_cmd(BackendCmd::LoadSignoff);
                self.send_cmd(BackendCmd::LoadProfiles);
                self.send_cmd(BackendCmd::LoadSlackJudge);
                self.send_cmd(BackendCmd::RefreshModelPicks);
                self.send_cmd(BackendCmd::LoadVoice);
            }
            SettingsPage::Errors => {
                self.settings.errors_loading = true;
                self.send_cmd(BackendCmd::LoadErrors {
                    before: None,
                    shell: self.settings.errors_shell,
                });
            }
            SettingsPage::Performance => {
                self.settings.timings_loading = true;
                self.settings.timeline = None;
                self.send_cmd(BackendCmd::LoadTimings {
                    session: self.last_chat_route.clone(),
                    before: None,
                });
            }
            SettingsPage::Usage => {
                self.settings.usage_loading = true;
                self.send_cmd(BackendCmd::LoadUsage);
            }
            SettingsPage::Logs => {
                self.settings.log_loading = true;
                self.trigger_gateway_log_load(None);
            }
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
            SettingsPage::Desktops => {
                self.send_cmd(BackendCmd::LoadDesktops);
            }
            SettingsPage::Environments => {
                self.send_cmd(BackendCmd::LoadEnvironments);
            }
        }
    }

    pub fn trigger_gateway_log_load(&mut self, before: Option<i64>) {
        self.settings.log_loading = true;
        self.send_cmd(BackendCmd::LoadGatewayLog {
            platform: (!self.settings.log_platform.is_empty())
                .then(|| self.settings.log_platform.clone()),
            kind: (!self.settings.log_kind.is_empty()).then(|| self.settings.log_kind.clone()),
            text: Some(self.settings.log_text.text.clone()),
            to_nako: self.settings.log_to_nako,
            before,
        });
    }

    fn current_draft_key(&self) -> Option<String> {
        match &self.route {
            ActiveRoute::NewChat => Some("new".to_owned()),
            ActiveRoute::Chat(id) => Some(id.clone()),
            ActiveRoute::Settings(_) | ActiveRoute::Docs => None,
        }
    }

    fn save_current_draft(&mut self) {
        let Some(key) = self.current_draft_key() else {
            return;
        };
        let text = self.composer.text.clone();
        if text.is_empty() {
            self.drafts.remove(&key);
        } else {
            self.drafts.insert(key, text);
        }
    }

    fn restore_draft(&mut self, key: &str) {
        let text = self.drafts.get(key).cloned().unwrap_or_default();
        self.composer = TextEdit::new(text);
        self.composer_menu_idx = 0;
    }

    pub fn active_model_choice(&self) -> Option<ModelChoice> {
        match &self.route {
            ActiveRoute::Chat(id) => self
                .session_models
                .get(id)
                .cloned()
                .or_else(|| self.default_model.clone()),
            ActiveRoute::NewChat => {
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
            ActiveRoute::Settings(_) | ActiveRoute::Docs => self.default_model.clone(),
        }
    }

    pub fn active_preset(&self) -> Option<&ModelPreset> {
        let mc = self.active_model_choice()?;
        let pid = mc.preset_id.as_deref()?;
        self.model_picks.presets.iter().find(|p| p.id == pid)
    }

    pub fn active_model_label(&self) -> String {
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

    pub fn pick_model(&mut self, provider: String, model: String) {
        let pick = ModelSelection {
            provider: Some(provider),
            model: Some(model),
            ..Default::default()
        };
        self.apply_chat_model_pick(pick);
    }

    pub fn pick_effort(&mut self, effort: String) {
        let val = if effort == "default" {
            String::new()
        } else {
            effort
        };
        self.effort_popover_open = false;
        let pick = ModelSelection {
            effort: Some(val),
            ..Default::default()
        };
        self.apply_chat_model_pick(pick);
    }

    pub fn pick_speed(&mut self, speed: String) {
        let val = if speed == "default" {
            String::new()
        } else {
            speed
        };
        self.speed_popover_open = false;
        let pick = ModelSelection {
            speed: Some(val),
            ..Default::default()
        };
        self.apply_chat_model_pick(pick);
    }

    pub fn reset_chat_model(&mut self) {
        self.model_picker_open = false;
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
            ActiveRoute::NewChat => {
                self.new_chat_model = None;
            }
            _ => {}
        }
    }

    fn apply_chat_model_pick(&mut self, pick: ModelSelection) {
        self.model_picker_open = false;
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
            ActiveRoute::NewChat => {
                let entry = self.new_chat_model.get_or_insert_with(Default::default);
                if pick.model.is_some() {
                    *entry = pick;
                } else {
                    if let Some(e) = pick.effort {
                        entry.effort = Some(e);
                    }
                    if let Some(s) = pick.speed {
                        entry.speed = Some(s);
                    }
                    entry.preset_id = None;
                }
            }
            _ => {}
        }
    }

    pub fn confirm_model_switch(&mut self) {
        if let Some(mut conf) = self.model_confirm.take() {
            conf.pick.confirm = Some(conf.confirmation);
            self.send_cmd(BackendCmd::SetSessionModel {
                session: conf.session_id,
                pick: conf.pick,
            });
        }
    }

    pub fn toggle_favorite(&mut self, provider: String, model: String) {
        let fav = ModelFavorite {
            provider,
            model,
            effort: None,
            speed: None,
        };
        if self.demo_mode {
            let key = fav.key();
            if let Some(pos) = self
                .model_picks
                .favorites
                .iter()
                .position(|f| f.key() == key)
            {
                self.model_picks.favorites.remove(pos);
            } else {
                self.model_picks.favorites.push(fav);
            }
            return;
        }
        self.send_cmd(BackendCmd::ToggleModelFavorite { favorite: fav });
    }

    pub fn send_composer(&mut self, tx: &mut Tx) {
        if !self.connected && !self.demo_mode {
            return;
        }
        if self.current.as_ref().is_some_and(OpenSession::is_read_only) {
            return;
        }
        let text = self.composer.text.trim().to_owned();
        if text.is_empty() && self.attachments.is_empty() {
            return;
        }
        let files: Vec<PathBuf> = self.attachments.drain(..).map(|a| a.path).collect();
        self.composer = TextEdit::default();
        self.composer_menu_idx = 0;
        if let Some(key) = self.current_draft_key() {
            self.drafts.remove(&key);
        }
        self.banner_error = None;

        if let ActiveRoute::Chat(ref session_id) = self.route
            && files.is_empty()
            && self.is_slash_command(&text)
        {
            self.send_cmd(BackendCmd::RunCommand {
                session: session_id.clone(),
                text,
            });
            return;
        }

        let client_id = format!("rune-{}", self.next_client_id);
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
                            status: Some("working".into()),
                            ..Default::default()
                        },
                    );
                    self.current = Some(OpenSession {
                        session: id.clone(),
                        title,
                        messages: vec![HistoryMessage::User {
                            text,
                            row_id: Some(Value::from(1)),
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
                if let Some(ref mut cur) = self.current
                    && cur.session == session_id
                {
                    let was_running = cur.running;
                    cur.messages.push(HistoryMessage::User {
                        text: text.clone(),
                        row_id: None,
                        timestamp: Some(chrono::Utc::now().timestamp() as f64),
                        images: None,
                        steered: Some(was_running),
                        sender: None,
                        origin: None,
                    });
                    cur.running = true;
                }
                if !self.demo_mode {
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
            ActiveRoute::Settings(_) | ActiveRoute::Docs => {}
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
        if let ActiveRoute::Chat(ref id) = self.route {
            self.send_cmd(BackendCmd::StopTurn {
                session: id.clone(),
            });
        }
    }

    pub fn add_attachments(&mut self, paths: &[PathBuf]) {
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
                path: path.clone(),
                name,
            });
        }
    }

    pub fn remove_attachment(&mut self, index: usize) {
        if index < self.attachments.len() {
            self.attachments.remove(index);
        }
    }

    pub fn answer_approval(&mut self, request_id: String, choice: String) {
        if let Some(ref mut cur) = self.current {
            cur.requests.retain(|r| r.id != request_id);
        }
        self.send_cmd(BackendCmd::AnswerRequest {
            request_id,
            result: json!({ "choice": choice }),
        });
    }

    pub fn answer_secret(&mut self, request_id: String, value: Option<String>) {
        if let Some(ref mut cur) = self.current {
            cur.requests.retain(|r| r.id != request_id);
        }
        self.secret_dock_input = TextEdit::default();
        self.secret_dock_revealed = false;
        let result = match value {
            Some(v) => json!({ "value": v }),
            None => json!({ "declined": true }),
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
        let answers: serde_json::Map<String, Value> = self
            .clarify_answers
            .remove(&request_id)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(k, v)| {
                let t = v.text.trim().to_owned();
                (!t.is_empty()).then_some((k, Value::String(t)))
            })
            .collect();
        if answers.is_empty() {
            return;
        }
        if let Some(ref mut cur) = self.current {
            cur.requests.retain(|r| r.id != request_id);
        }
        self.send_cmd(BackendCmd::AnswerRequest {
            request_id,
            result: json!({ "answers": Value::Object(answers) }),
        });
    }

    pub fn open_search(&mut self) {
        self.search_open = true;
        self.search_hits.clear();
        self.search_loading = false;
        if !self.demo_mode {
            self.send_cmd(BackendCmd::LoadArchivedSessions);
        }
    }

    pub fn trigger_search(&mut self) {
        let q = self.search_input.text.trim().to_owned();
        if q.len() < 2 {
            self.search_hits.clear();
            self.search_loading = false;
            return;
        }
        if self.demo_mode {
            let low = q.to_ascii_lowercase();
            self.search_hits = self
                .sessions
                .iter()
                .filter(|s| s.title.to_ascii_lowercase().contains(&low))
                .map(|s| SearchHit {
                    id: s.id.clone(),
                    title: s.title.clone(),
                    snippet: format!("Matched in {}", s.title),
                    archived: false,
                    at: s.started_at,
                })
                .collect();
            return;
        }
        self.search_loading = true;
        self.send_cmd(BackendCmd::Search { query: q });
    }

    pub fn start_rename(&mut self, session_id: String) {
        let title = self
            .sessions
            .iter()
            .find(|s| s.id == session_id)
            .map(|s| s.title.clone())
            .unwrap_or_default();
        self.rename_input = TextEdit::new(title);
        self.rename_target = Some(session_id);
        self.actions_menu_session = None;
    }

    pub fn commit_rename(&mut self) {
        let Some(session_id) = self.rename_target.take() else {
            return;
        };
        let title = self.rename_input.text.trim().to_owned();
        if title.is_empty() {
            return;
        }
        if let Some(row) = self.sessions.iter_mut().find(|r| r.id == session_id) {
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
        self.group_picker_session = Some(session_id);
        self.group_picker_input = TextEdit::default();
        self.actions_menu_session = None;
        if !self.demo_mode {
            self.send_cmd(BackendCmd::LoadGroups);
        }
    }

    pub fn start_group_rename(&mut self, group: &ChatGroup) {
        self.group_rename_id = Some(group.id.clone());
        self.group_rename_input = TextEdit::new(group.name.clone());
        self.group_menu_id = None;
    }

    pub fn commit_group_rename(&mut self) {
        let Some(gid) = self.group_rename_id.take() else {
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
            body: json!({ "name": name }),
        });
    }

    pub fn start_edit_preset(&mut self, existing: Option<ModelPreset>) {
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
        self.settings.editing_preset = Some(base);
    }

    pub fn save_editing_preset(&mut self) {
        let Some(mut preset) = self.settings.editing_preset.clone() else {
            return;
        };
        let name = self.settings.preset_name_input.text.trim().to_owned();
        if name.is_empty() {
            self.banner_error = Some("Give the preset a name.".to_owned());
            return;
        }
        preset.name = name;
        preset.icon = self.settings.preset_icon_input.text.trim().to_owned();
        let instr = self.settings.preset_instructions_input.text.trim().to_owned();
        preset.instructions = (!instr.is_empty()).then_some(instr);
        self.settings.editing_preset = None;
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
            return;
        }
        self.send_cmd(BackendCmd::SaveModelPreset { preset });
    }

    pub fn ensure_chat_images(&mut self) {
        let Some(ref cur) = self.current else { return };
        let session = cur.session.clone();
        let mut urls = Vec::new();
        for msg in &cur.messages {
            match msg {
                HistoryMessage::Assistant { text, row_id, .. } => {
                    let (_, files) = crate::model::split_reply_media(text);
                    let rid = crate::model::row_id_i64(row_id);
                    for f in files {
                        if is_image_path(&f) {
                            urls.push(file_api_url(&session, &f, rid));
                        }
                    }
                }
                HistoryMessage::User {
                    text,
                    images,
                    row_id,
                    ..
                } => {
                    let (_, parsed) = crate::model::split_user_media(text);
                    let rid = crate::model::row_id_i64(row_id);
                    for f in images.iter().flatten().chain(parsed.iter()) {
                        if is_image_path(f) && !f.starts_with("blob:") && !f.starts_with("data:") {
                            urls.push(file_api_url(&session, f, rid));
                        }
                    }
                }
                _ => {}
            }
        }
        for url in urls {
            if !self.fetched_images.contains_key(&url) && self.inflight_images.insert(url.clone()) {
                self.send_cmd(BackendCmd::FetchFile { url });
            }
        }
    }

    pub fn apply_event(&mut self, event: BackendEvent, tx: &mut Tx) {
        match event {
            BackendEvent::MeLoaded { origin, me } => {
                self.config.origin = Some(origin);
                self.config.save();
                self.connected = me.connected;
                let signed_in = me.signed_in;
                if let Some(ref name) = me.name {
                    self.settings.name_input = TextEdit::new(name.clone());
                }
                self.me = Some(me);
                if signed_in {
                    self.screen = Screen::Main;
                    self.signing_in = false;
                    self.auth_error = None;
                } else {
                    self.screen = Screen::SignIn;
                }
            }
            BackendEvent::NameSaved(name) => {
                if let Some(ref mut me) = self.me {
                    me.name = Some(name.clone());
                }
                self.settings.name_input = TextEdit::new(name);
            }
            BackendEvent::SignedOut => {
                self.config.cookie = None;
                self.config.save();
                self.linked = false;
                self.connected = false;
                self.me = None;
                self.screen = Screen::SignIn;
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
            BackendEvent::WsLinked(linked) => {
                self.linked = linked;
            }
            BackendEvent::HubConnected(build) => {
                self.connected = true;
                if build.is_some() {
                    self.agent = build;
                }
                self.send_cmd(BackendCmd::RefreshSessions);
                if let ActiveRoute::Chat(ref id) = self.route {
                    self.send_cmd(BackendCmd::LoadSession {
                        id: id.clone(),
                        refresh: true,
                    });
                }
            }
            BackendEvent::HubDisconnected => {
                self.connected = false;
                self.agent = None;
            }
            BackendEvent::AgentBuild(build) => {
                self.agent = Some(build);
            }
            BackendEvent::SessionsLoaded(rows) => {
                self.sessions = rows;
                self.sessions_loaded = true;
            }
            BackendEvent::ArchivedSessionsLoaded(rows) => {
                self.archived_sessions = rows;
            }
            BackendEvent::CommandsLoaded(cmds) => {
                self.commands = cmds;
            }
            BackendEvent::DefaultModelLoaded(choice) => {
                self.default_model = Some(choice);
            }
            BackendEvent::ModelPicksLoaded(picks) => {
                self.model_picks = picks;
            }
            BackendEvent::SessionLoaded { session, refresh } => {
                let matches_route =
                    matches!(&self.route, ActiveRoute::Chat(id) if id == &session.session);
                if !matches_route {
                    return;
                }
                self.loading_session = false;
                if let Some(live) = session.live.clone() {
                    if session.running {
                        self.live = live;
                    } else {
                        self.live = Live::default();
                    }
                } else if !session.running {
                    self.live = Live::default();
                }
                tx.set_title(format!("{} - Nako", session.title));
                self.current = Some(session);
                self.ensure_chat_images();
                if !refresh {
                    tx.scroll_to_bottom_instant("chat-scroll");
                }
            }
            BackendEvent::OlderLoaded { session_id, older } => {
                self.loading_older = false;
                if let Some(ref mut cur) = self.current
                    && cur.session == session_id
                {
                    let mut merged = older.messages;
                    merged.append(&mut cur.messages);
                    cur.messages = merged;
                    cur.start = older.start;
                    cur.cursor = older.cursor;
                }
                self.ensure_chat_images();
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
                self.process_log = Some((process_id, output));
            }
            BackendEvent::SessionModelLoaded { session_id, choice } => {
                self.session_models.insert(session_id, choice);
            }
            BackendEvent::ModelConfirmationNeeded {
                session_id,
                pick,
                confirmation,
                message,
            } => {
                self.model_confirm = Some(ModelConfirmState {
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
                        self.send_cmd(BackendCmd::LoadSession {
                            id: cur.session.clone(),
                            refresh: true,
                        });
                    }
                    return;
                }
                let is_open = matches!(&self.route, ActiveRoute::Chat(id) if id == &session);
                let mut needs_group_refresh = false;
                if let Some(row) = self.sessions.iter_mut().find(|r| r.id == session) {
                    row.status = status.clone();
                    row.finished = Some(unread && !is_open);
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
                    && !cur.requests.iter().any(|r| r.id == request.id)
                {
                    cur.requests.push(request);
                    tx.scroll_to_bottom("chat-scroll");
                }
            }
            BackendEvent::RequestClosed { session, id } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.requests.retain(|r| r.id != id);
                }
            }
            BackendEvent::Alert {
                session,
                title,
                body,
            } => {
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
            }
            BackendEvent::SessionMoved { from, to } => {
                if matches!(&self.route, ActiveRoute::Chat(id) if id == &from) {
                    self.open_session(to, tx);
                }
                self.send_cmd(BackendCmd::RefreshSessions);
            }
            BackendEvent::TurnStarted { session } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.running = true;
                    self.live = Live::default();
                    self.send_cmd(BackendCmd::LoadProcesses {
                        session: session.clone(),
                    });
                    tx.scroll_to_bottom("chat-scroll");
                }
            }
            BackendEvent::LiveMessageUpdate { session, message } => {
                if self.current.as_ref().is_some_and(|c| c.session == session) {
                    let after = self.live.tools.len();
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
                    tx.scroll_to_bottom("chat-scroll");
                }
            }
            BackendEvent::LiveToolUpdate { session, tool } => {
                if self.current.as_ref().is_some_and(|c| c.session == session) {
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
                    tx.scroll_to_bottom("chat-scroll");
                }
            }
            BackendEvent::MessageQueued { session, item } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.running = true;
                    let q = cur.queued.get_or_insert_with(Vec::new);
                    if !q.iter().any(|existing| existing.id == item.id) {
                        q.push(item);
                    }
                }
            }
            BackendEvent::MessageSteered { session, id } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    if let Some(ref mut q) = cur.queued {
                        q.retain(|item| item.id != id);
                    }
                    self.send_cmd(BackendCmd::LoadSession {
                        id: session,
                        refresh: true,
                    });
                }
            }
            BackendEvent::TurnSynced {
                session,
                live,
                queued,
            } => {
                if let Some(ref mut cur) = self.current
                    && cur.session == session
                {
                    cur.running = true;
                    cur.queued = Some(queued);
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
                    self.live = Live::default();
                    self.send_cmd(BackendCmd::LoadSession {
                        id: session.clone(),
                        refresh: true,
                    });
                    self.send_cmd(BackendCmd::LoadProcesses { session });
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
            BackendEvent::FileFetched { url, bytes } => {
                self.inflight_images.remove(&url);
                let img = self.image_cache.load(Arc::<[u8]>::from(bytes));
                self.fetched_images.insert(url, img);
            }
            BackendEvent::GroupsLoaded(groups) => {
                self.groups = groups;
            }
            BackendEvent::RemoteInvalidated(kind) => match kind {
                "profile" => {
                    self.send_cmd(BackendCmd::RefreshSessions);
                    self.send_cmd(BackendCmd::LoadProfiles);
                }
                "secrets" => self.send_cmd(BackendCmd::LoadSecrets),
                "providers" => self.send_cmd(BackendCmd::LoadProviders),
                "mcp" => self.send_cmd(BackendCmd::LoadMcp),
                "prs" => {
                    if let ActiveRoute::Chat(ref id) = self.route {
                        self.send_cmd(BackendCmd::LoadSession {
                            id: id.clone(),
                            refresh: true,
                        });
                    }
                }
                _ => {}
            },

            // Settings events
            BackendEvent::PasskeysLoaded(keys) => {
                self.settings.passkeys = keys;
                self.settings.passkeys_loaded = true;
            }
            BackendEvent::SignoffLoaded(on) => {
                self.settings.signoff_on = on;
            }
            BackendEvent::ProfilesLoaded(p) => {
                self.settings.profiles = Some(p);
            }
            BackendEvent::SlackJudgeLoaded(choice) => {
                self.settings.slack_judge = choice;
            }
            BackendEvent::VoiceLoaded(v) => {
                self.settings.voice = v;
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
            BackendEvent::TimingsLoaded { page, append } => {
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
            BackendEvent::UsageLoaded(u) => {
                self.settings.usage_loading = false;
                self.settings.usage_unavailable = u.is_none();
                self.settings.usage = u;
            }
            BackendEvent::GatewayLogLoaded { page, append } => {
                self.settings.log_loading = false;
                if append {
                    self.settings.log_rows.extend(page.rows);
                } else {
                    self.settings.log_rows = page.rows;
                }
                self.settings.log_before = page.before;
            }
            BackendEvent::ProvidersLoaded(list) => {
                self.settings.providers_unavailable = list.is_none();
                self.settings.providers = list;
            }
            BackendEvent::SecretsLoaded(list) => {
                self.settings.secrets_unavailable = list.is_none();
                self.settings.secrets = list;
            }
            BackendEvent::SecretRevealed { name, value, copy } => {
                if copy {
                    tx.copy(value);
                    self.settings.notice = Some(format!("Copied {name}"));
                } else {
                    self.revealed_secrets.insert(name, value);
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
            BackendEvent::DesktopsLoaded(rows) => {
                self.settings.desktops = rows;
                self.settings.desktops_loaded = true;
            }
            BackendEvent::EnvironmentsLoaded(data) => {
                self.settings.environments = data;
                self.settings.environments_loaded = true;
            }
            BackendEvent::SettingsNotice(msg) => {
                self.settings.notice = Some(msg);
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
                self.docs.active_doc_id = Some(doc.doc.doc_id.clone());
                self.docs.content = Some(doc);
            }

            BackendEvent::Error(msg) => {
                self.loading_session = false;
                self.loading_older = false;
                self.search_loading = false;
                self.settings.errors_loading = false;
                self.settings.timings_loading = false;
                self.settings.usage_loading = false;
                self.settings.log_loading = false;
                self.docs.loading_list = false;
                self.docs.loading_doc = false;
                self.docs.searching = false;
                self.banner_error = Some(msg);
            }
        }
    }

    pub fn is_favorite(&self, provider: &str, model: &str) -> bool {
        let key = format!("{}:{model}::", model_provider_key(provider));
        self.model_picks.favorites.iter().any(|f| f.key() == key)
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
        self.screen = Screen::Main;
        self.connected = true;
        self.linked = true;
        self.sessions_loaded = true;
        self.me = Some(Me {
            signed_in: true,
            has_passkeys: true,
            connected: true,
            origin: Some(DEFAULT_ORIGIN.to_owned()),
            name: Some("Quill".into()),
            environments: Some(true),
            machine_load: Some(true),
        });
        self.settings.name_input = TextEdit::new("Quill");
        self.agent = Some(AgentBuild {
            version: "0.4.12".into(),
            build: "0.4.12+345d3b3".into(),
            queued: None,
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
        self.sessions = vec![
            SessionRow {
                id: "ses-inbox".into(),
                title: "Notifications".into(),
                started_at: now - 300.0,
                notifications: Some(true),
                unread: Some(true),
                ..Default::default()
            },
            SessionRow {
                id: "ses-pin-1".into(),
                title: "Daily ops & deploys".into(),
                started_at: now - 3600.0,
                pinned: Some(true),
                finished: Some(true),
                ..Default::default()
            },
            SessionRow {
                id: "ses-rune-1".into(),
                title: "Rune desktop canary port".into(),
                started_at: now - 120.0,
                status: if streaming {
                    Some("working".into())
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
                status: Some("needs you".into()),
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
                finished: Some(true),
                ..Default::default()
            },
        ];
        self.default_model = Some(ModelChoice {
            provider: "anthropic".into(),
            model: "claude-opus-4-6".into(),
            effort: Some("high".into()),
            speed: Some("fast".into()),
            efforts: Some(vec!["low".into(), "medium".into(), "high".into()]),
            speeds: Some(vec!["normal".into(), "fast".into()]),
            providers: Some(vec![
                ModelProvider {
                    provider: "anthropic".into(),
                    label: "Anthropic".into(),
                    models: vec!["claude-opus-4-6".into(), "claude-sonnet-4-6".into()],
                },
                ModelProvider {
                    provider: "google".into(),
                    label: "Google".into(),
                    models: vec!["gemini-4-neon".into(), "gemini-3-flash".into()],
                },
            ]),
            ..Default::default()
        });
        self.model_picks = ModelPicks {
            presets: vec![ModelPreset {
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
            }],
            favorites: vec![ModelFavorite {
                provider: "anthropic".into(),
                model: "claude-opus-4-6".into(),
                effort: None,
                speed: None,
            }],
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
        self.settings.profiles = Some(ProfilesState {
            profile: "default".into(),
            profiles: vec!["default".into(), "work".into()],
        });
        self.settings.passkeys = vec![Passkey {
            id: "pk-1".into(),
            label: "Windows Desktop".into(),
            current: Some(true),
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
                slug: "anthropic".into(),
                label: "Anthropic".into(),
                description: "Claude models".into(),
                kind: "key".into(),
                connected: true,
                source: "vault".into(),
                env_var: "ANTHROPIC_API_KEY".into(),
                ..Default::default()
            },
            ProviderInfo {
                slug: "openai".into(),
                label: "OpenAI".into(),
                description: "GPT and o-series models".into(),
                kind: "key".into(),
                connected: false,
                env_var: "OPENAI_API_KEY".into(),
                ..Default::default()
            },
        ]);
        self.settings.mcp = Some(McpList {
            codex: false,
            servers: vec![crate::model::McpServer {
                name: "nako".into(),
                url: "http://127.0.0.1:4100/mcp".into(),
                enabled: true,
                status: "connected".into(),
                auth: "none".into(),
                ..Default::default()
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
                    row_id: Some(Value::from(1)),
                    timestamp: Some(now - 120.0),
                    images: None,
                    steered: None,
                    sender: None,
                    origin: None,
                },
                HistoryMessage::Tool {
                    name: "read_file".into(),
                    context: Some("portal/web/src/hooks/use-portal.ts".into()),
                    tool_call_id: Some("tc-1".into()),
                },
                HistoryMessage::Tool {
                    name: "run_command".into(),
                    context: Some("cargo check --manifest-path portal/desktop-rune/Cargo.toml".into()),
                    tool_call_id: Some("tc-2".into()),
                },
                HistoryMessage::Assistant {
                    text: "built the native rust client in `portal/desktop-rune` against the existing portal apis and websocket stream.\n\n| layer | electron shell | rune canary |\n| --- | --- | --- |\n| renderer | chromium + react | native gpu (wgpu / metal / d3d12) |\n| markdown | streamdown | rune-kit streaming markdown |\n| auth | loopback pkce | same loopback pkce |\n\n```rust\nlet (kit, colors) = theme::nako_kit(dark);\nMarkdown::new(&msg.text).selectable(true).build(&kit)\n```".into(),
                    timestamp: Some(now - 60.0),
                    reasoning: Some("checked portal api routes, csrf origin rules, and rune-kit streaming markdown.".into()),
                    label: None,
                    row_id: Some(Value::from(4)),
                },
            ],
            requests: if streaming {
                vec![PortalRequest {
                    id: "req-1".into(),
                    method: "approval".into(),
                    answerable: true,
                    params: crate::model::RequestParams {
                        description: Some("Build release binary for desktop testing".into()),
                        command: Some("cargo build --release".into()),
                        choices: Some(vec!["once".into(), "session".into(), "deny".into()]),
                        ..Default::default()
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
                        context: "portal/desktop-rune".into(),
                        state: "done".into(),
                    },
                    LiveTool {
                        id: "lt-2".into(),
                        name: "render_snapshot".into(),
                        context: "chat-dark.png".into(),
                        state: "running".into(),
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
        self.docs.content = Some(DocContentResponse {
            kind: "markdown".into(),
            doc,
            markdown: Some("# ERP MCP Documentation\n\nAll ledger checks run read-only first.\n\n- Use Snowflake for historical reads\n- Keep the root guide lean".into()),
            ..Default::default()
        });
    }

    pub fn load_demo_connect(&mut self) {
        self.demo_mode = true;
        self.config.theme = ThemePref::Dark;
        self.screen = Screen::Connect;
        self.origin_input = TextEdit::new(DEFAULT_ORIGIN);
    }
}

pub fn short_model_name(raw: &str) -> String {
    raw.rsplit('/').next().unwrap_or(raw).to_owned()
}
