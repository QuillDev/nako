use crate::backend::{BackendBridge, BackendCmd, BackendEvent, file_api_url};
use crate::config::{AppConfig, DEFAULT_ORIGIN, ThemePref, normalize_origin};
use crate::model::{
    AgentBuild, ChatGroup, CommandItem, CommandNote, HistoryMessage, Live, LiveMessage, LiveTool,
    Me, ModelChoice, ModelProvider, ModelSelection, OpenSession, PortalRequest, SearchHit,
    SessionRow, is_image_path,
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ActiveRoute {
    NewChat,
    Chat(String),
}

#[derive(Clone, Debug)]
pub struct PendingAttachment {
    pub path: PathBuf,
    pub name: String,
}

pub struct AppState {
    pub config: AppConfig,
    pub screen: Screen,
    pub route: ActiveRoute,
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
    pub sidebar_filter: TextEdit,
    pub sessions: Vec<SessionRow>,
    pub sessions_loaded: bool,
    pub folded_groups: HashSet<String>,
    pub actions_menu_session: Option<String>,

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

    // Composer state
    pub composer: TextEdit,
    pub drafts: HashMap<String, String>,
    pub attachments: Vec<PendingAttachment>,
    pub drop_hover: bool,
    pub commands: Vec<CommandItem>,
    pub default_model: Option<ModelChoice>,
    pub session_models: HashMap<String, ModelChoice>,
    pub new_chat_model: Option<ModelSelection>,
    pub model_picker_open: bool,
    pub model_filter: TextEdit,
    pub next_client_id: u64,

    // Dialogs & overlays
    pub search_open: bool,
    pub search_input: TextEdit,
    pub search_hits: Vec<SearchHit>,
    pub search_loading: bool,
    pub rename_target: Option<String>,
    pub rename_input: TextEdit,
    pub lightbox_url: Option<String>,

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
            backend: None,
            origin_input,
            me: None,
            connected: false,
            linked: false,
            agent: None,
            signing_in: false,
            auth_error: None,
            banner_error: None,
            sidebar_filter: TextEdit::default(),
            sessions: Vec::new(),
            sessions_loaded: false,
            folded_groups: HashSet::new(),
            actions_menu_session: None,
            current: None,
            loading_session: false,
            loading_older: false,
            live: Live::default(),
            command_notes: HashMap::new(),
            expanded_tools: HashSet::new(),
            expanded_reasoning: HashSet::new(),
            expanded_system: HashSet::new(),
            clarify_answers: HashMap::new(),
            composer: TextEdit::default(),
            drafts: HashMap::new(),
            attachments: Vec::new(),
            drop_hover: false,
            commands: Vec::new(),
            default_model: None,
            session_models: HashMap::new(),
            new_chat_model: None,
            model_picker_open: false,
            model_filter: TextEdit::default(),
            next_client_id: 1,
            search_open: false,
            search_input: TextEdit::default(),
            search_hits: Vec::new(),
            search_loading: false,
            rename_target: None,
            rename_input: TextEdit::default(),
            lightbox_url: None,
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

    pub fn cycle_theme(&mut self) {
        self.config.theme = self.config.theme.next();
        self.config.save();
    }

    pub fn toggle_sidebar(&mut self) {
        self.sidebar_open = !self.sidebar_open;
        self.config.sidebar_open = self.sidebar_open;
        self.config.save();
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

    pub fn open_new_chat(&mut self, tx: &mut Tx) {
        self.save_current_draft();
        self.route = ActiveRoute::NewChat;
        self.current = None;
        self.live = Live::default();
        self.loading_session = false;
        self.actions_menu_session = None;
        self.model_picker_open = false;
        self.restore_draft("new");
        self.send_cmd(BackendCmd::Watch {
            session: None,
            looking: true,
        });
        tx.set_title("Nako");
    }

    pub fn open_session(&mut self, id: String, tx: &mut Tx) {
        if matches!(&self.route, ActiveRoute::Chat(cur) if cur == &id) && self.current.is_some() {
            return;
        }
        self.save_current_draft();
        self.route = ActiveRoute::Chat(id.clone());
        self.loading_session = !self.demo_mode;
        self.loading_older = false;
        self.live = Live::default();
        self.actions_menu_session = None;
        self.model_picker_open = false;
        self.restore_draft(&id);

        // Clear unread badge optimistically in sidebar.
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

    fn current_draft_key(&self) -> String {
        match &self.route {
            ActiveRoute::NewChat => "new".to_owned(),
            ActiveRoute::Chat(id) => id.clone(),
        }
    }

    fn save_current_draft(&mut self) {
        let key = self.current_draft_key();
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
    }

    pub fn active_model_choice(&self) -> Option<&ModelChoice> {
        match &self.route {
            ActiveRoute::Chat(id) => self.session_models.get(id).or(self.default_model.as_ref()),
            ActiveRoute::NewChat => self.default_model.as_ref(),
        }
    }

    pub fn active_model_label(&self) -> String {
        if let ActiveRoute::NewChat = self.route
            && let Some(ref pick) = self.new_chat_model
            && let Some(ref m) = pick.model
        {
            return short_model_name(m);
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

    pub fn pick_model(&mut self, provider: String, model: String) {
        let pick = ModelSelection {
            provider: Some(provider),
            model: Some(model),
            ..Default::default()
        };
        self.model_picker_open = false;
        match &self.route {
            ActiveRoute::Chat(id) => {
                self.send_cmd(BackendCmd::SetSessionModel {
                    session: id.clone(),
                    pick,
                });
            }
            ActiveRoute::NewChat => {
                self.new_chat_model = Some(pick);
            }
        }
    }

    pub fn pick_effort(&mut self, effort: String) {
        let val = if effort == "default" {
            String::new()
        } else {
            effort
        };
        let pick = ModelSelection {
            effort: Some(val.clone()),
            ..Default::default()
        };
        match &self.route {
            ActiveRoute::Chat(id) => {
                self.send_cmd(BackendCmd::SetSessionModel {
                    session: id.clone(),
                    pick,
                });
            }
            ActiveRoute::NewChat => {
                let entry = self.new_chat_model.get_or_insert_with(Default::default);
                entry.effort = Some(val);
            }
        }
    }

    pub fn pick_speed(&mut self, speed: String) {
        let val = if speed == "default" {
            String::new()
        } else {
            speed
        };
        let pick = ModelSelection {
            speed: Some(val.clone()),
            ..Default::default()
        };
        match &self.route {
            ActiveRoute::Chat(id) => {
                self.send_cmd(BackendCmd::SetSessionModel {
                    session: id.clone(),
                    pick,
                });
            }
            ActiveRoute::NewChat => {
                let entry = self.new_chat_model.get_or_insert_with(Default::default);
                entry.speed = Some(val);
            }
        }
    }

    pub fn send_composer(&mut self, tx: &mut Tx) {
        let text = self.composer.text.trim().to_owned();
        if text.is_empty() && self.attachments.is_empty() {
            return;
        }
        let files: Vec<PathBuf> = self.attachments.drain(..).map(|a| a.path).collect();
        self.composer = TextEdit::default();
        let key = self.current_draft_key();
        self.drafts.remove(&key);
        self.banner_error = None;

        // Check if this is a slash command in an existing session.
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
                    cur.messages.push(HistoryMessage::User {
                        text: text.clone(),
                        row_id: None,
                        timestamp: Some(chrono::Utc::now().timestamp() as f64),
                        images: None,
                        steered: Some(cur.running),
                        sender: None,
                        origin: None,
                    });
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

    pub fn answer_clarify(&mut self, request_id: String, qid: String, value: String) {
        if let Some(ref mut cur) = self.current {
            cur.requests.retain(|r| r.id != request_id);
        }
        self.send_cmd(BackendCmd::AnswerRequest {
            request_id,
            result: json!({ "answers": { qid: value } }),
        });
    }

    pub fn open_search(&mut self) {
        self.search_open = true;
        self.search_hits.clear();
        self.search_loading = false;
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
                self.me = Some(me);
                if signed_in {
                    self.screen = Screen::Main;
                    self.signing_in = false;
                    self.auth_error = None;
                } else {
                    self.screen = Screen::SignIn;
                }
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
            BackendEvent::CommandsLoaded(cmds) => {
                self.commands = cmds;
            }
            BackendEvent::DefaultModelLoaded(choice) => {
                self.default_model = Some(choice);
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
            BackendEvent::SessionModelLoaded { session_id, choice } => {
                self.session_models.insert(session_id, choice);
            }
            BackendEvent::StatusChanged {
                session,
                status,
                unread,
            } => {
                if session.is_empty() {
                    // `sessions.changed` signal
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
            BackendEvent::MessageSteered { session, id, .. } => {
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
                        id: session,
                        refresh: true,
                    });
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
            BackendEvent::Error(msg) => {
                self.loading_session = false;
                self.loading_older = false;
                self.search_loading = false;
                self.banner_error = Some(msg);
            }
        }
    }

    /// Populates realistic fixture data for headless visual verification (`--scene chat`, etc.).
    pub fn load_demo_chat(&mut self, streaming: bool, light: bool) {
        self.demo_mode = true;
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
        self.agent = Some(AgentBuild {
            version: "0.4.12".into(),
            build: "0.4.12+345d3b3".into(),
            queued: None,
        });
        let grp = ChatGroup {
            id: "grp-rune".into(),
            name: "Rune Desktop".into(),
            color: "purple".into(),
            goal: Some("Native GPU desktop canary".into()),
            lead_session: Some("ses-rune-1".into()),
        };
        self.sessions = vec![
            SessionRow {
                id: "ses-inbox".into(),
                title: "Notifications".into(),
                started_at: 1_796_670_000.0,
                notifications: Some(true),
                unread: Some(true),
                ..Default::default()
            },
            SessionRow {
                id: "ses-pin-1".into(),
                title: "Daily ops & deploys".into(),
                started_at: 1_796_668_000.0,
                pinned: Some(true),
                finished: Some(true),
                ..Default::default()
            },
            SessionRow {
                id: "ses-rune-1".into(),
                title: "Rune desktop canary port".into(),
                started_at: 1_796_675_000.0,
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
                started_at: 1_796_674_000.0,
                status: Some("needs you".into()),
                group: Some(grp),
                ..Default::default()
            },
            SessionRow {
                id: "ses-3".into(),
                title: "Fix WMS kit swap reconciliation".into(),
                started_at: 1_796_660_000.0,
                ..Default::default()
            },
            SessionRow {
                id: "ses-4".into(),
                title: "ERP Q4 margin tie-out".into(),
                started_at: 1_796_640_000.0,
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
                    models: vec!["gemini-3-pro".into(), "gemini-3-flash".into()],
                },
            ]),
            ..Default::default()
        });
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
        ];
        self.route = ActiveRoute::Chat("ses-rune-1".into());
        self.current = Some(OpenSession {
            session: "ses-rune-1".into(),
            title: "Rune desktop canary port".into(),
            running: streaming,
            messages: vec![
                HistoryMessage::User {
                    text: "port the nako desktop ui onto rune so i can test it against portal.nako.bot".into(),
                    row_id: Some(Value::from(1)),
                    timestamp: Some(1_796_674_800.0),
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
                    text: "built the native rust client in `portal/desktop-rune` against the existing portal apis and websocket stream.\n\n| layer | electron shell | rune canary |\n| --- | --- | --- |\n| renderer | chromium + react | native gpu (wgpu / metal) |\n| markdown | streamdown | rune-kit streaming markdown |\n| auth | loopback pkce | same loopback pkce |\n\n```rust\nlet (kit, colors) = theme::nako_kit(dark);\nMarkdown::new(&msg.text).selectable(true).build(&kit)\n```".into(),
                    timestamp: Some(1_796_674_920.0),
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
