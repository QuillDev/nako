use crate::api;
use crate::backend::{BackendCmd, SessionCreds};
use crate::contracts::{
    AccountStatus, ChangeRole, ContextItem, ContextQuery, InviteUser, MemberRole, PortalRole,
    PortalUser, PortalUsers, Publication, ShareSnapshot, SnapshotItem, SnapshotQuery,
};
use crate::state::{ActiveModal, AppState, SettingsPage};
use rune::TextEdit;
use rune_kit::ComboboxState;

#[derive(Debug)]
pub enum AccessRequest {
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
    Users(PortalUsers),
    Invitation(String),
    Changed,
    Defaults(String, bool),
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
            Self::Users => Users(c.call(api::list_users()).await?),
            Self::Invite(body) => Invitation(c.call(api::invite_user(body)).await?.url),
            Self::Role(profile, role) => {
                c.call(api::change_role(&profile, ChangeRole { role }))
                    .await?;
                Changed
            }
            Self::Revoke(profile) => {
                c.call(api::revoke_user(&profile)).await?;
                Changed
            }
            Self::Defaults => {
                let me = c.call(api::get_me()).await?;
                if !me.signed_in {
                    return Err("401".into());
                }
                Defaults(
                    me.profile.unwrap_or_default(),
                    me.publish_default.unwrap_or(false),
                )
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
    pub users: Option<PortalUsers>,
    pub profile_picker: ComboboxState,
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
    User {
        profile: String,
        status: Option<AccountStatus>,
        role: MemberRole,
    },
    InviteLink {
        url: String,
        copied: bool,
    },
    Revoke(String),
    Publish {
        title: String,
        session: String,
        published: bool,
    },
    Snapshot(SnapshotItem),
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
            SettingsPage::Context => self.me.as_ref().is_some_and(|m| m.role.is_some()),
            SettingsPage::Users => self
                .me
                .as_ref()
                .is_some_and(|m| m.role == Some(PortalRole::Owner)),
            _ => self.owner(),
        }
    }

    pub fn edit_user(&mut self, user: Option<&PortalUser>) {
        self.access.profile_picker = Default::default();
        self.access.role_picker = Default::default();
        self.access.error = None;
        let profile = user
            .map(|u| u.profile.clone())
            .or_else(|| self.access.users.as_ref()?.profiles.first().cloned())
            .unwrap_or_default();
        self.modal = ActiveModal::Access(AccessDialog::User {
            profile,
            status: user.map(|u| u.status),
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
        self.access.busy = true;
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
            Users(users) => self.access.users = Some(users),
            Invitation(url) => {
                self.modal = ActiveModal::Access(AccessDialog::InviteLink { url, copied: false });
                self.request_access(AccessRequest::Users);
            }
            Changed => {
                self.close_modal();
                self.request_access(AccessRequest::Users);
            }
            Defaults(profile, value) => {
                if let Some(me) = &mut self.me {
                    me.profile = Some(profile);
                    me.publish_default = Some(value);
                }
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
