use crate::api;
use crate::backend::{BackendCmd, SessionCreds};
use crate::contracts::{
    AccountStatus, ChangeRole, ChatConnection, ChatPlatform, ClaimConnection, ContextItem,
    ContextQuery, InviteUser, MemberRole, PortalRole, PortalUser, PortalUsers, Publication,
    SetConnection, ShareSnapshot, SnapshotItem, SnapshotQuery,
};
use crate::state::{ActiveModal, AppState, SettingsPage};
use rune::TextEdit;
use rune_kit::ComboboxState;

pub struct LinkCode(String);

impl std::fmt::Debug for LinkCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}

#[derive(Debug)]
pub enum AccessRequest {
    Connections,
    Claim(LinkCode),
    Connect(String, SetConnection),
    Disconnect(Option<String>, SetConnection),
    Users,
    Invite(InviteUser),
    Role(String, MemberRole),
    Revoke(String),
    Defaults,
    PublishDefault(bool),
    Chats(ContextQuery),
    Snapshots(SnapshotQuery),
    Publish(String, bool),
    Share(ShareSnapshot),
}

#[derive(Debug)]
pub enum AccessResult {
    Connections(Vec<ChatConnection>),
    ConnectionChanged,
    Users(PortalUsers),
    Invitation(String),
    Changed,
    PublishedDefault(bool),
    Chats(Vec<ContextItem>, bool),
    Snapshots(Vec<SnapshotItem>),
    Published(String, bool),
    Shared,
}

impl AccessRequest {
    pub async fn run(self, c: &SessionCreds) -> Result<AccessResult, String> {
        use AccessResult::*;
        Ok(match self {
            Self::Connections => Connections(c.call(api::list_connections()).await?.connections),
            Self::Claim(LinkCode(code)) => {
                c.call(api::claim_connection(ClaimConnection { code }))
                    .await
                    .map_err(|e| {
                        if e == "401" {
                            e
                        } else {
                            "Couldn’t link this account. Check the code or request a new one."
                                .into()
                        }
                    })?;
                ConnectionChanged
            }
            Self::Connect(id, body) => {
                c.call(api::connect_user(&id, body)).await?;
                ConnectionChanged
            }
            Self::Disconnect(target, body) => {
                c.call(match target {
                    Some(id) => api::disconnect_user(&id, body),
                    None => api::disconnect_self(body),
                })
                .await?;
                ConnectionChanged
            }
            Self::Users => Users(c.call(api::list_users()).await?),
            Self::Invite(body) => Invitation(c.call(api::invite_user(body)).await?.url),
            Self::Role(account_id, role) => {
                c.call(api::change_role(&account_id, ChangeRole { role }))
                    .await?;
                Changed
            }
            Self::Revoke(account_id) => {
                c.call(api::revoke_user(&account_id)).await?;
                Changed
            }
            Self::Defaults => {
                let me = c.call(api::get_me()).await?;
                if !me.signed_in {
                    return Err("401".into());
                }
                PublishedDefault(me.publish_default.unwrap_or(false))
            }
            Self::PublishDefault(published) => PublishedDefault(
                c.call(api::set_publish_default(Publication { published }))
                    .await?
                    .published,
            ),
            Self::Chats(query) => {
                let more = query.before.is_some();
                Chats(c.call(api::list_context(query)).await?, more)
            }
            Self::Snapshots(query) => Snapshots(c.call(api::list_snapshots(query)).await?),
            Self::Publish(id, published) => Published(
                id.clone(),
                c.call(api::publish_context(&id, Publication { published }))
                    .await?
                    .published,
            ),
            Self::Share(body) => {
                c.call(api::share_snapshot(body)).await?;
                Shared
            }
        })
    }
}

#[derive(Default)]
pub struct AccessState {
    pub connections: Option<Vec<ChatConnection>>,
    pub link_code: TextEdit,
    pub external_id: TextEdit,
    pub users: Option<PortalUsers>,
    pub invite_name: TextEdit,
    pub role_picker: ComboboxState,
    pub query: TextEdit,
    pub snapshots: bool,
    pub chats: Vec<ContextItem>,
    pub more: bool,
    pub items: Vec<SnapshotItem>,
    pub busy: bool,
    pub error: Option<String>,
    generation: u64,
}

#[derive(Clone, Debug)]
pub enum AccessDialog {
    Connection {
        back: Option<(PortalUser, MemberRole)>,
        platform: ChatPlatform,
        linked_id: Option<String>,
    },
    User {
        user: Option<PortalUser>,
        role: MemberRole,
    },
    InviteLink {
        url: String,
        copied: bool,
    },
    Revoke(PortalUser),
    Publish {
        title: String,
        session: String,
        published: bool,
    },
    Snapshot(SnapshotItem),
}

impl PortalUser {
    pub fn active_member(&self) -> bool {
        self.status == AccountStatus::Active && self.role != PortalRole::Owner
    }
}

impl AppState {
    pub fn owner(&self) -> bool {
        // A signed-in legacy server predates roles and only serves its owner.
        self.me.as_ref().map_or(self.backend.is_none(), |m| {
            m.signed_in && matches!(m.role, None | Some(PortalRole::Owner))
        })
    }

    pub fn settings_allowed(&self, page: SettingsPage) -> bool {
        match page {
            SettingsPage::General | SettingsPage::Account => true,
            SettingsPage::Models | SettingsPage::Providers => {
                self.owner() || self.me.as_ref().is_some_and(|m| m.signed_in)
            }
            SettingsPage::Connections => self.me.as_ref().is_some_and(|m| {
                m.signed_in && matches!(m.role, Some(PortalRole::User | PortalRole::Admin))
            }),
            SettingsPage::Context => self.me.as_ref().is_some_and(|m| m.role.is_some()),
            SettingsPage::Users => self
                .me
                .as_ref()
                .is_some_and(|m| m.role == Some(PortalRole::Owner)),
            _ => self.owner(),
        }
    }

    pub fn load_connections(&mut self) {
        self.access.connections = None;
        self.request_access(AccessRequest::Connections);
    }

    pub fn claim_connection(&mut self) {
        let code = self.access.link_code.text.trim();
        if !self.access.busy && self.access.connections.is_some() && !code.is_empty() {
            let request = AccessRequest::Claim(LinkCode(code.to_owned()));
            self.access.link_code = TextEdit::default();
            self.request_access(request);
        }
    }

    pub fn edit_user(&mut self, user: Option<&PortalUser>) {
        if user.is_some_and(PortalUser::active_member) {
            self.load_connections();
        }
        self.access.invite_name = Default::default();
        self.access.role_picker = Default::default();
        self.access.error = None;
        self.modal = ActiveModal::Access(AccessDialog::User {
            user: user.cloned(),
            role: if user.is_some_and(|u| u.role == PortalRole::Admin) {
                MemberRole::Admin
            } else {
                MemberRole::User
            },
        });
    }

    pub fn load_context(&mut self, more: bool) {
        if !more {
            self.access.chats.clear();
            self.access.items.clear();
            self.access.more = false;
        }
        let term = self.access.query.text.trim();
        let q = (!term.is_empty()).then(|| term.to_owned());
        self.request_access(if self.access.snapshots {
            AccessRequest::Snapshots(SnapshotQuery { q })
        } else {
            let before = if more {
                self.access.chats.last().map(|c| c.session.clone())
            } else {
                None
            };
            AccessRequest::Chats(ContextQuery { q, before })
        });
    }

    pub fn request_access(&mut self, request: AccessRequest) {
        self.access.generation += 1;
        self.access.error = None;
        self.access.busy = !matches!(request, AccessRequest::Connections);
        self.send_cmd(BackendCmd::Access(self.access.generation, request));
    }

    pub fn access_result(&mut self, generation: u64, result: Result<AccessResult, String>) {
        use AccessResult::*;
        if generation != self.access.generation {
            return;
        }
        self.access.busy = false;
        let result = match result {
            Ok(value) => value,
            Err(err) => {
                self.access.error = Some(err);
                return;
            }
        };
        match result {
            Connections(rows) => self.access.connections = Some(rows),
            ConnectionChanged => {
                if matches!(
                    self.modal,
                    ActiveModal::Access(AccessDialog::Connection { .. })
                ) {
                    self.close_modal();
                }
                self.load_connections();
            }
            Users(users) => self.access.users = Some(users),
            Invitation(url) => {
                self.modal = ActiveModal::Access(AccessDialog::InviteLink { url, copied: false });
                self.request_access(AccessRequest::Users);
            }
            Changed => {
                self.close_modal();
                self.request_access(AccessRequest::Users);
            }
            PublishedDefault(value) => {
                if let Some(me) = &mut self.me {
                    me.publish_default = Some(value);
                }
            }
            Chats(rows, more) => {
                self.access.more = rows.len() == 100;
                if !more {
                    self.access.chats.clear();
                }
                self.access.chats.extend(rows);
            }
            Snapshots(rows) => self.access.items = rows,
            Published(id, published) => {
                if let Some(chat) = self.access.chats.iter_mut().find(|chat| chat.session == id) {
                    chat.published = published;
                }
                if let Some(chat) = self.current.as_mut().filter(|chat| chat.session == id) {
                    chat.published = Some(published);
                }
                self.invalidate_cached_session(&id);
                self.close_modal();
            }
            Shared => {
                self.close_modal();
                self.load_context(false);
            }
        }
    }
}
