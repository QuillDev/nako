//! The parts of modules that run on this computer. The server offers them, the owner turns them on here, and another
//! program does the work. One that may use `chat` gets a panel beside it with a chat of its own.

use crate::AppState;
use nako_client_backend_types::{BackendCmd, ClientStart, ProgramChat, ProgramMessage};
use nako_client_contracts::{ChatStatus, ModuleSend};
use nako_client_config::ClientModule;
use nako_client_model::{HistoryMessage, ModuleInfo};
use rune::{TextEdit, Tx};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// The panel's window.
pub const PANEL: &str = "module-chat";

/// This computer, as a module names it. None where modules can't run programs.
const PLATFORM: Option<&str> = if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
    Some("windows-x64")
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    Some("macos-arm64")
} else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    Some("linux-x64")
} else {
    None
};

/// Clicking the program takes the focus from the panel first, so the click that follows must not open it again.
const SAME_CLICK: Duration = Duration::from_millis(600);

/// Shows the panel beside a program at this corner, or hides it.
pub type Panel = Box<dyn Fn(Option<Option<(i32, i32)>>)>;

/// What was said to a module but isn't in its chat yet.
#[derive(Default)]
pub struct Unsent {
    pub said: Vec<HistoryMessage>,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct ClientModules {
    pub panel: Option<Panel>,
    /// Why a module isn't running here.
    pub errors: HashMap<String, String>,
    /// The module whose panel is open.
    pub open: Option<String>,
    pub draft: TextEdit,
    pub unsent: HashMap<String, Unsent>,
    running: HashSet<String>,
    /// The chats each program was told about.
    told: HashMap<String, HashMap<String, (String, Option<ChatStatus>)>>,
    focused: bool,
    left: Option<rune::time::Instant>,
}

impl AppState {
    fn module(&self, name: &str) -> Option<&ModuleInfo> {
        self.settings.modules.iter().flatten().find(|m| m.name == name)
    }

    pub fn module_title(&self, name: &str) -> String {
        self.module(name).map_or(name, |m| &m.title).to_owned()
    }

    /// What to install here for a module that is on and has a program for this computer.
    pub fn client_part(&self, name: &str) -> Option<ClientStart> {
        let client = self.module(name).filter(|m| m.enabled)?.client.as_ref()?;
        let program = client.programs.iter().find(|p| Some(p.platform.as_str()) == PLATFORM)?;
        let at = self.client_module(name).and_then(|module| module.at);
        Some(ClientStart { name: name.to_owned(), program: program.file.clone(), files: client.files.clone(), at })
    }

    fn client_module(&self, name: &str) -> Option<&ClientModule> {
        self.config.client_modules.get(name).filter(|module| module.server == self.origin_str())
    }

    pub fn client_on(&self, name: &str) -> bool {
        self.client_module(name).is_some_and(|module| module.on)
    }

    pub fn edit_client_module(&mut self, name: &str, edit: impl FnOnce(&mut ClientModule)) {
        let server = self.origin_str();
        let module = self.config.client_modules.entry(name.to_owned()).or_default();
        if module.server != server {
            *module = ClientModule { server, ..ClientModule::default() };
        }
        let before = module.clone();
        edit(module);
        if *module != before && !self.demo_mode {
            self.config.save();
        }
    }

    pub fn set_client_module(&mut self, name: &str, on: bool) {
        self.edit_client_module(name, |module| module.on = on);
        self.client.errors.remove(name);
        self.sync_client_modules();
    }

    /// Starts what the server offers and is on here, and stops the rest.
    pub fn sync_client_modules(&mut self) {
        if self.demo_mode {
            return;
        }
        let modules = self.settings.modules.iter().flatten();
        let wanted: Vec<ClientStart> =
            modules.filter(|m| self.client_on(&m.name)).filter_map(|m| self.client_part(&m.name)).collect();
        let before = self.client.running.clone();
        let stopped: Vec<String> =
            self.client.running.iter().filter(|name| !wanted.iter().any(|w| w.name == **name)).cloned().collect();
        for name in stopped {
            self.client.running.remove(&name);
            if self.client.open.as_ref() == Some(&name) {
                self.hide_client_chat();
            }
            self.send_cmd(BackendCmd::StopClientModule(name));
        }
        for start in wanted {
            if self.client.running.insert(start.name.clone()) {
                self.client.errors.remove(&start.name);
                self.client.told.remove(&start.name);
                self.send_cmd(BackendCmd::StartClientModule(start.clone()));
                if self.linked {
                    self.tell_linked(&start.name);
                }
            }
        }
        if self.client.running != before {
            self.list_client_modules();
            self.tell_client_chats();
        }
    }

    fn client_can(&self, name: &str, ability: &str) -> bool {
        let client = self.module(name).and_then(|m| m.client.as_ref());
        client.is_some_and(|client| client.can.iter().any(|can| can == ability))
    }

    fn running_with(&self, ability: &str) -> Vec<String> {
        self.client.running.iter().filter(|name| self.client_can(name, ability)).cloned().collect()
    }

    fn to_client(&self, name: &str, line: String) {
        self.send_cmd(BackendCmd::ToClientModule { name: name.to_owned(), line });
    }

    fn json_to_client(&self, name: &str, word: &str, body: &impl serde::Serialize) {
        let body = serde_json::to_string(body).expect("line serializes as JSON");
        self.to_client(name, format!("{word} {body}"));
    }

    fn list_client_modules(&self) {
        if self.linked {
            self.send_cmd(BackendCmd::ListClientModules(self.running_with("channels")));
        }
    }

    fn tell_linked(&self, name: &str) {
        if self.client_can(name, "channels") {
            self.to_client(name, if self.linked { "linked" } else { "unlinked" }.to_owned());
        }
    }

    /// The live connection to the server opened or closed.
    pub fn client_link_changed(&self) {
        self.list_client_modules();
        for name in &self.client.running {
            self.tell_linked(name);
        }
    }

    /// Passes a program's message on. While there is no connection it is dropped.
    pub fn send_from_client(&self, name: &str, message: &str) {
        if let Ok(ProgramMessage { channel, data }) = serde_json::from_str(message)
            && self.linked
            && self.client_can(name, "channels")
        {
            self.send_cmd(BackendCmd::SendModuleMessage(ModuleSend { module: name.to_owned(), channel, data }));
        }
    }

    pub fn message_to_client(&self, message: ModuleSend) {
        if self.client.running.contains(&message.module) && self.client_can(&message.module, "channels") {
            let ModuleSend { module, channel, data } = message;
            self.json_to_client(&module, "message", &ProgramMessage { channel, data });
        }
    }

    /// Tells programs that may use `chats` what changed since they last heard.
    pub fn tell_client_chats(&mut self) {
        if !self.sessions_loaded {
            return;
        }
        for name in self.running_with("chats") {
            let own = self.client_module(&name).and_then(|module| module.session.clone());
            let now: HashMap<_, _> =
                self.sessions.iter().map(|row| (row.id.clone(), (row.title.clone(), row.status))).collect();
            let before = self.client.told.insert(name.clone(), now.clone()).unwrap_or_default();
            let gone = before.iter().filter(|(id, _)| !now.contains_key(*id)).map(|(id, (title, _))| (id, title, None));
            let changed = now.iter().filter(|(id, chat)| before.get(*id) != Some(*chat));
            for (id, title, status) in gone.chain(changed.map(|(id, (title, status))| (id, title, *status))) {
                self.json_to_client(&name, "chat", &ProgramChat { id, title, status, own: own.as_ref() == Some(id) });
            }
        }
    }

    pub fn client_ended(&mut self, name: &str, error: String) {
        self.client.running.remove(name);
        self.list_client_modules();
        self.client.errors.insert(name.to_owned(), error);
        if self.client.open.as_deref() == Some(name) {
            self.hide_client_chat();
        }
    }

    pub fn client_clicked(&mut self, name: &str) {
        let may_chat = self.client_can(name, "chat");
        if self.client.open.is_some() {
            self.hide_client_chat();
        } else if may_chat && self.client.left.is_none_or(|left| left.elapsed() > SAME_CLICK) {
            self.client.open = Some(name.to_owned());
            self.client.focused = false;
            self.load_client_chat();
            let at = self.client_module(name).and_then(|module| module.at);
            if let Some(panel) = &self.client.panel {
                panel(Some(at));
            }
        }
    }

    /// The panel got the keyboard, or lost it because something else was clicked.
    pub fn client_chat_focus(&mut self, focused: bool) {
        if focused {
            self.client.focused = true;
        } else if self.client.focused && self.client.open.is_some() {
            self.client.left = Some(rune::time::now());
            self.hide_client_chat();
        }
    }

    pub fn hide_client_chat(&mut self) {
        self.client.open = None;
        self.client.focused = false;
        if let Some(panel) = &self.client.panel {
            panel(None);
        }
    }

    pub fn client_session(&self) -> Option<String> {
        self.client_module(self.client.open.as_deref()?)?.session.clone()
    }

    /// Whether this chat is in the open panel, so it needs no alert.
    pub fn shows_client_chat(&self, session: &str) -> bool {
        self.client_session().as_deref() == Some(session)
    }

    pub fn move_client_chat(&mut self, from: &str, to: &str) {
        let names: Vec<String> = self.config.client_modules.keys().cloned().collect();
        for name in names {
            if self.client_module(&name).is_some_and(|module| module.session.as_deref() == Some(from)) {
                self.edit_client_module(&name, |module| module.session = Some(to.to_owned()));
            }
        }
        if self.shows_client_chat(to) {
            self.load_client_chat();
        }
    }

    /// Reads what is new in the open panel's chat.
    pub fn load_client_chat(&self) {
        if let Some(session) = self.client_session() {
            let since = self.mini_threads.get(&session).and_then(|chat| chat.refresh_from);
            self.send_cmd(BackendCmd::LoadMiniThread { session, since });
        }
    }

    pub fn send_client_chat(&mut self) {
        let Some(name) = self.client.open.clone() else { return };
        let text = self.client.draft.text.trim().to_owned();
        let session = self.client_session();
        let unsent = self.client.unsent.entry(name.clone()).or_default();
        // The first message starts the chat. A second one waits until there is one to send it to.
        let starting = session.is_none() && unsent.error.is_none() && !unsent.said.is_empty();
        if text.is_empty() || starting {
            return;
        }
        if unsent.error.take().is_some() {
            unsent.said.clear();
        }
        unsent.said.push(HistoryMessage::User {
            text: text.clone(),
            row_id: None,
            timestamp: Some(chrono::Utc::now().timestamp() as f64),
            images: None,
            steered: None,
            sender: None,
            origin: None,
            speaker: None,
            earlier: None,
        });
        self.client.draft = TextEdit::default();
        self.send_cmd(BackendCmd::TellClientModule { name, session, text });
    }

    pub fn client_told(&mut self, name: &str, result: Result<String, String>) {
        match result {
            Ok(session) => {
                self.edit_client_module(name, |module| module.session = Some(session));
                self.load_client_chat();
            }
            Err(error) => {
                self.client.unsent.entry(name.to_owned()).or_default().error = Some(format!("That didn’t send. {error}"));
            }
        }
    }

    /// The open panel's chat was read, so what was said is in it.
    pub fn client_chat_loaded(&mut self) {
        let Some(name) = self.client.open.clone() else { return };
        let Some(chat) = self.client_session().and_then(|id| self.mini_threads.get(&id)) else { return };
        let words = |message: &HistoryMessage| match message {
            HistoryMessage::User { text, .. } => Some(text.trim().to_owned()),
            _ => None,
        };
        let read: Vec<String> = chat.messages.iter().filter_map(words).collect();
        if let Some(unsent) = self.client.unsent.get_mut(&name) {
            unsent.said.retain(|message| words(message).is_none_or(|text| !read.contains(&text)));
        }
    }

    /// Opens a link from the panel in the main window.
    pub fn open_in_app(&self, url: String) {
        let Some(app) = crate::runtime::app_handle() else { return };
        if nako_client_links::parse_portal_target(&url, &self.origin_str()).is_some() {
            app.show();
            app.focus();
        }
        app.update(move |s: &mut AppState, tx: &mut Tx| s.open_link(&url, tx));
    }
}
