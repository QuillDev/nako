use crate::api;
use crate::backend::{BackendCmd, SessionCreds};
use crate::contracts::{
    AccountStatus, ChangeRole, ChatConnection, ChatContact, ChatPlatform, ClaimConnection,
    InviteUser, MemberRole, PortalRole, PortalUser, PortalUsers, SetConnection,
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
}

#[derive(Debug)]
pub enum AccessResult {
    Connections(Vec<ChatConnection>),
    ConnectionChanged,
    Users(PortalUsers),
    Invitation(String),
    Changed,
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
        })
    }
}

#[derive(Default)]
pub struct AccessState {
    pub connections: Option<Vec<ChatConnection>>,
    pub link_code: TextEdit,
    pub external_id: TextEdit,
    pub users: Option<PortalUsers>,
    pub users_filter: TextEdit,
    pub invite_name: TextEdit,
    pub role_picker: ComboboxState,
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
    Contact {
        contact: ChatContact,
        invite: bool,
        target: Option<String>,
        role: MemberRole,
    },
    InviteLink {
        url: String,
        copied: bool,
    },
    Revoke(PortalUser),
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
            SettingsPage::Models | SettingsPage::Providers | SettingsPage::Usage => {
                self.owner() || self.me.as_ref().is_some_and(|m| m.signed_in)
            }
            SettingsPage::Connections => self.me.as_ref().is_some_and(|m| {
                m.signed_in && matches!(m.role, Some(PortalRole::User | PortalRole::Admin))
            }),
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

    fn directory_has_connections(&self) -> bool {
        self.access
            .users
            .as_ref()
            .is_some_and(|u| u.connections.is_some())
    }

    pub fn link_targets(&self, platform: ChatPlatform) -> impl Iterator<Item = &PortalUser> {
        self.access
            .users
            .iter()
            .flat_map(|data| &data.users)
            .filter(move |u| {
                u.active_member()
                    && !self
                        .access
                        .connections
                        .iter()
                        .flatten()
                        .any(|c| c.account_id == u.account_id && c.platform == platform)
            })
    }

    pub fn edit_contact(&mut self, contact: ChatContact) {
        let invite = self.link_targets(contact.platform).next().is_none();
        self.access.invite_name = TextEdit::new(&contact.name);
        self.access.role_picker = Default::default();
        self.access.error = None;
        self.modal = ActiveModal::Access(AccessDialog::Contact {
            contact,
            invite,
            target: None,
            role: MemberRole::User,
        });
    }

    pub fn edit_user(&mut self, user: Option<&PortalUser>) {
        if user.is_some_and(PortalUser::active_member) && !self.directory_has_connections() {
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
                    ActiveModal::Access(
                        AccessDialog::Connection { .. } | AccessDialog::Contact { .. }
                    )
                ) {
                    self.close_modal();
                }
                if self.owner() && self.directory_has_connections() {
                    self.request_access(AccessRequest::Users);
                } else {
                    self.load_connections();
                }
            }
            Users(users) => {
                self.access.connections = users.connections.clone();
                self.access.users = Some(users);
            }
            Invitation(url) => {
                self.modal = ActiveModal::Access(AccessDialog::InviteLink { url, copied: false });
                self.request_access(AccessRequest::Users);
            }
            Changed => {
                self.close_modal();
                self.request_access(AccessRequest::Users);
            }
        }
    }
}
