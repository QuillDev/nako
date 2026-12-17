use super::{inline_error, section_heading, setting_row};
use crate::access::{AccessDialog, AccessRequest};
use crate::contracts::{
    AccountStatus, ChatPlatform, InviteUser, MemberRole, PortalRole, PortalUser, SetConnection,
    ShareSnapshot, SnapshotSource,
};
use crate::icons;
use crate::model::format_datetime;
use crate::state::{ActiveModal, AppState};
use crate::ui::{
    is_phone,
    modal::{MODAL_PADDING, Modal},
    skeleton,
    slide_confirm::slide_to_confirm,
};
use nako_rune_ui::{TextInput, dropdown};
use rune::{Cx, El, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ComboboxOption, ControlSize, CopyButton, Kit, SegmentedControl, Switch,
};

fn note(label: &str, k: &Kit) -> El {
    text(label)
        .font(k.ty.text_small)
        .color(k.c.text_muted)
        .w_full()
        .wrap()
}

fn role_label(role: PortalRole) -> &'static str {
    match role {
        PortalRole::Owner => "Owner",
        PortalRole::Admin => "Admin",
        PortalRole::User => "User",
    }
}

pub fn defaults(s: &AppState, k: &Kit) -> Option<El> {
    let me = s.me.as_ref()?;
    let published = me.publish_default?;
    let role = role_label(me.role?);
    let label = "Publish my context by default";
    let toggle = Switch::new(published)
        .label(label)
        .hide_label()
        .on_toggle(move |s: &mut AppState| {
            if !s.access.busy {
                s.request_access(AccessRequest::PublishDefault(!published));
            }
        })
        .build(k);
    let help = "Everyone signed in can ask Nako about published chats. This only affects new Portal chats. Change individual chats in Settings → Context.";
    Some(
        col()
            .w_full()
            .gap(6.0)
            .child(section_heading(role, k))
            .child(setting_row(label, k, toggle))
            .child(note(help, k))
            .children(s.access.error.as_deref().map(|err| inline_error(err, k))),
    )
}

fn two_lines(title: &str, meta: &str, k: &Kit) -> El {
    col()
        .grow(1.0)
        .min_w(0.0)
        .gap(3.0)
        .child(
            text(title)
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .truncate(),
        )
        .child(text(meta).font(k.ty.small).color(k.c.text_muted).truncate())
}

pub fn connections(s: &AppState, k: &Kit) -> El {
    let code = &s.access.link_code;
    let input = TextInput::new("connection-code", code)
        .label("One-time code")
        .placeholder("One-time code")
        .secure()
        .autofill(rune::Autofill::OneTimeCode)
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.access.link_code)
        .on_submit(|s: &mut AppState, _| s.claim_connection())
        .build(k);
    let link = Button::new("Link account")
        .variant(ButtonVariant::Submit)
        .disabled(s.access.busy || s.access.connections.is_none() || code.text.trim().is_empty())
        .on_press(AppState::claim_connection)
        .build(k);
    let id = s.me.as_ref().and_then(|me| me.account_id.as_deref());
    let help = "Send !link to Nako in a one-on-one DM on Slack or Discord. Enter the code from your own DM within 10 minutes. Never share it.";
    col()
        .w_full()
        .gap(12.0)
        .child(note(help, k))
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(el().grow(1.0).min_w(0.0).child(input))
                .child(link),
        )
        .children(
            s.access
                .error
                .as_deref()
                .filter(|_| matches!(s.modal, ActiveModal::None))
                .map(|e| inline_error(e, k)),
        )
        .children(id.map(|id| connection_rows(s, id, k)))
}

fn platform_name(platform: ChatPlatform) -> &'static str {
    match platform {
        ChatPlatform::Slack => "Slack",
        ChatPlatform::Discord => "Discord",
    }
}

fn connection_rows(s: &AppState, account_id: &str, k: &Kit) -> El {
    let Some(rows) = &s.access.connections else {
        return if s.access.error.is_none() {
            skeleton::list_rows(2, true, k)
        } else {
            el()
        };
    };
    let mut list = col().w_full().gap(2.0);
    for platform in [ChatPlatform::Slack, ChatPlatform::Discord] {
        let linked_id = rows
            .iter()
            .find(|c| c.account_id == account_id && c.platform == platform)
            .map(|c| c.user_id.clone());
        let mut item = row()
            .w_full()
            .center_y()
            .min_h(52.0)
            .gap(8.0)
            .child(two_lines(
                platform_name(platform),
                linked_id.as_deref().unwrap_or("Not linked"),
                k,
            ));
        if linked_id.is_some() || s.owner() {
            let action = if linked_id.is_some() {
                "Unlink"
            } else {
                "Link"
            };
            item = item.child(
                Button::new(action)
                    .control_size(ControlSize::Small)
                    .variant(ButtonVariant::Neutral)
                    .disabled(s.access.busy)
                    .on_press(move |s: &mut AppState| {
                        let back = match &s.modal {
                            ActiveModal::Access(AccessDialog::User {
                                user: Some(user),
                                role,
                            }) => Some((user.clone(), *role)),
                            _ => None,
                        };
                        s.access.external_id = Default::default();
                        s.access.error = None;
                        s.modal = ActiveModal::Access(AccessDialog::Connection {
                            back,
                            platform,
                            linked_id: linked_id.clone(),
                        });
                    })
                    .build(k),
            );
        }
        list = list.child(item);
    }
    list
}

pub fn users(s: &AppState, k: &Kit, phone: bool) -> El {
    let mut header = row().w_full().center_y();
    if !phone {
        header = header.child(text("Users").font(k.ty.body_medium).color(k.c.text_base));
    }
    let invite = Button::new("Invite user")
        .variant(ButtonVariant::Submit)
        .icon(&icons::PLUS)
        .disabled(s.access.busy || s.access.users.is_none())
        .on_press(|s: &mut AppState| s.edit_user(None))
        .build(k);
    let mut list = col()
        .w_full()
        .child(header.child(el().grow(1.0)).child(invite));
    if !matches!(s.modal, ActiveModal::Access(_))
        && let Some(err) = s.access.error.as_deref()
    {
        return list.child(inline_error(err, k));
    }
    let Some(data) = &s.access.users else {
        return list.child(skeleton::list_rows(4, true, k));
    };
    for (idx, user) in data.users.iter().enumerate() {
        let owner = user.role == PortalRole::Owner;
        let name = user.name.trim();
        let title = match (owner, name) {
            (true, "") => "You".to_owned(),
            (true, _) => format!("{name} (you)"),
            _ => name.to_owned(),
        };
        let initial = title
            .chars()
            .next()
            .unwrap_or('?')
            .to_uppercase()
            .to_string();
        let mut item = row()
            .key(format!("user-{}", user.account_id))
            .w_full()
            .h(if phone { 70.0 } else { 66.0 })
            .center_y()
            .gap(12.0)
            .child(
                el().size(34.0, 34.0)
                    .radius(17.0)
                    .center()
                    .fill(k.c.layer_03)
                    .child(text(initial).font(k.ty.ui).color(k.c.text_base)),
            )
            .child(two_lines(&title, user.status.as_str(), k))
            .child(
                text(role_label(user.role))
                    .font(k.ty.ui)
                    .color(k.c.text_muted),
            );
        if idx > 0 {
            item = item.border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base);
        }
        item = if owner {
            item.child(el().w(15.0))
        } else {
            let user = user.clone();
            item.role("button")
                .label(format!("Manage {}", user.name))
                .focusable(true)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| s.edit_user(Some(&user)))
                .child(icon(&icons::CHEVRON_RIGHT, 15.0).color(k.c.icon_muted))
        };
        list = list.child(item);
    }
    list
}

fn team_workspace(s: &AppState) -> bool {
    s.me.as_ref().is_some_and(|me| me.team_workspace == Some(true))
}

pub fn context(s: &AppState, k: &Kit) -> El {
    let a = &s.access;
    let mut list = col().w_full().gap(10.0);
    if s.me
        .as_ref()
        .is_some_and(|me| me.role == Some(PortalRole::Owner)
            || (me.role == Some(PortalRole::Admin) && !team_workspace(s)))
    {
        list = list.child(
            SegmentedControl::new(&["Chats", "Docs & Slack"], Some(a.snapshots as usize))
                .fit()
                .label("Context source")
                .on_pick(|s: &mut AppState, i, _| {
                    s.access.snapshots = i == 1;
                    s.access.query = Default::default();
                    s.load_context(false);
                })
                .build(k),
        );
    }
    let (help, placeholder) = if a.snapshots {
        (
            "Publish a copy for everyone signed in. Later changes aren’t included. Unpublish and publish again to update it.",
            "Search cached docs and Slack threads",
        )
    } else {
        (
            if team_workspace(s) {
                "Everyone signed in can ask Nako about published chats, including future messages. Only you and the owner can search your unpublished chats."
            } else {
                "Everyone signed in can ask Nako about published chats, including future messages. Owners and admins can also search unpublished chats."
            },
            "Search chats",
        )
    };
    list = list.child(note(help, k)).child(
        TextInput::new("context-search", &a.query)
            .width(None)
            .leading_icon(&icons::SEARCH)
            .placeholder(placeholder)
            .label(placeholder)
            .on_edit(|s: &mut AppState| &mut s.access.query)
            .on_change(|s: &mut AppState, _| s.load_context(false))
            .build(k),
    );
    if let Some(err) = a.error.as_deref() {
        list = list.child(inline_error(err, k));
    }
    if a.items.is_empty() && a.chats.is_empty() {
        if a.busy {
            return list.child(skeleton::list_rows(4, true, k));
        }
        if a.error.is_some() {
            return list;
        }
        return list.child(note(
            if a.snapshots && a.query.text.trim().is_empty() {
                "No published copies. Search for a doc or thread to publish."
            } else {
                "No matches."
            },
            k,
        ));
    }
    for chat in &a.chats {
        let title = if chat.title.is_empty() {
            "Untitled chat"
        } else {
            &chat.title
        };
        let meta = format!("{} · {}", chat.name, format_datetime(chat.started_at));
        list = list.child(publication_row(
            title,
            &meta,
            chat.published,
            AccessDialog::Publish {
                title: format!("{title} · {}", chat.name),
                session: chat.session.clone(),
                published: chat.published,
            },
            k,
        ));
    }
    for item in &a.items {
        let source = match item.source {
            SnapshotSource::Doc => "Doc".to_owned(),
            SnapshotSource::Slack => format!("Slack · {}", item.channel),
        };
        list = list.child(publication_row(
            &item.title,
            &source,
            item.published,
            AccessDialog::Snapshot(item.clone()),
            k,
        ));
    }
    if a.more {
        list = list.child(
            Button::new("Load more")
                .disabled(a.busy)
                .on_press(|s: &mut AppState| s.load_context(true))
                .build(k),
        );
    }
    list
}

fn publication_row(title: &str, meta: &str, published: bool, dialog: AccessDialog, k: &Kit) -> El {
    let label = if published { "Unpublish" } else { "Publish" };
    row()
        .w_full()
        .center_y()
        .min_h(50.0)
        .gap(10.0)
        .child(two_lines(title, meta, k))
        .child(
            Button::new(label)
                .control_size(ControlSize::Small)
                .variant(ButtonVariant::Neutral)
                .on_press(move |s: &mut AppState| {
                    s.access.error = None;
                    s.modal = ActiveModal::Access(dialog.clone());
                })
                .build(k),
        )
}

fn user_form(
    s: &AppState,
    user: Option<&PortalUser>,
    role: MemberRole,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let mut body = col().w_full().gap(12.0);
    if let Some(user) = user {
        body = body.child(
            text(&user.name)
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .w_full()
                .wrap(),
        );
    } else {
        body = body.child(
            TextInput::new("invite-name", &s.access.invite_name)
                .width(None)
                .placeholder("Display name")
                .label("Display name")
                .on_edit(|s: &mut AppState| &mut s.access.invite_name)
                .build(k),
        );
    }
    let roles = [
        ComboboxOption::new("user", "User"),
        ComboboxOption::new("admin", "Admin"),
    ];
    let picker = dropdown(
        k,
        "invite-role",
        "Role",
        Some(role.as_str()),
        &s.access.role_picker,
        &roles,
        |s: &mut AppState| &mut s.access.role_picker,
    )
    .configure(|menu| {
        menu.on_choose(|s: &mut AppState, id, _| {
            if let ActiveModal::Access(AccessDialog::User { role, .. }) = &mut s.modal {
                *role = if id == "admin" {
                    MemberRole::Admin
                } else {
                    MemberRole::User
                };
            }
        })
    })
    .build(k, layer);
    let scope = match role {
        MemberRole::Admin if !team_workspace(s) => {
            "Can search and publish everyone’s context, but can’t manage users or gateway settings."
        }
        MemberRole::Admin | MemberRole::User => "Can search their own context and anything published to everyone.",
    };
    body = body
        .child(setting_row("Role", k, picker))
        .child(note(scope, k));
    let Some(user) = user else { return body };
    if user.active_member() {
        body = body
            .child(section_heading("Connected accounts", k))
            .child(connection_rows(s, &user.account_id, k));
    }
    if user.status == AccountStatus::Revoked {
        body = body.child(note(
            "Only invite the same person again. They’ll regain access to their chat history.",
            k,
        ));
    }
    if user.status == AccountStatus::Invited {
        body = body.child(note(
            "Creating another link cancels the previous invite.",
            k,
        ));
    }
    if user.status != AccountStatus::Revoked {
        let user = user.clone();
        body = body.child(
            Button::new("Revoke access")
                .variant(ButtonVariant::Ghost)
                .icon(&icons::TRASH)
                .on_press(move |s: &mut AppState| {
                    s.modal = ActiveModal::Access(AccessDialog::Revoke(user.clone()))
                })
                .build(k),
        );
    }
    body
}

fn submit(s: &mut AppState) {
    let ActiveModal::Access(dialog) = &s.modal else {
        return;
    };
    if s.access.busy {
        return;
    }
    let request = match dialog.clone() {
        AccessDialog::Connection {
            back,
            platform,
            linked_id,
        } => {
            let target = back.map(|(u, _)| u.account_id);
            if let Some(user_id) = linked_id {
                AccessRequest::Disconnect(target, SetConnection { platform, user_id })
            } else {
                let Some(id) = target else { return };
                let user_id = s.access.external_id.text.trim().to_owned();
                if user_id.is_empty() {
                    return;
                }
                AccessRequest::Connect(id, SetConnection { platform, user_id })
            }
        }
        AccessDialog::User {
            user: Some(user),
            role,
        } if user.status == AccountStatus::Active => AccessRequest::Role(user.account_id, role),
        AccessDialog::User { user, role } => {
            let (name, account_id) = match user {
                Some(user) => (user.name, Some(user.account_id)),
                None => (s.access.invite_name.text.trim().to_owned(), None),
            };
            AccessRequest::Invite(InviteUser {
                name,
                role,
                account_id,
            })
        }
        AccessDialog::Revoke(user) => AccessRequest::Revoke(user.account_id),
        AccessDialog::Publish {
            session, published, ..
        } => AccessRequest::Publish(session, !published),
        AccessDialog::Snapshot(item) => AccessRequest::Share(ShareSnapshot {
            source: item.source,
            channel: item.channel,
            id: item.id,
            published: !item.published,
        }),
        AccessDialog::InviteLink { .. } => return,
    };
    s.request_access(request);
}

pub fn dialog(
    s: &AppState,
    dialog: &AccessDialog,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let mut menus = Vec::new();
    let (title, action, body) = match dialog {
        AccessDialog::Connection {
            back,
            platform,
            linked_id,
        } => {
            let name = platform_name(*platform);
            let member = back
                .as_ref()
                .map_or("your Portal account", |(u, _)| u.name.as_str());
            if let Some(id) = linked_id {
                (
                    "Unlink account?",
                    "Unlink",
                    note(
                        &format!(
                            "Unlink {name} ID {id} from {member}? This stops access through that account. Linking again starts a new chat history."
                        ),
                        k,
                    ),
                )
            } else {
                let label = format!("{name} user ID");
                let help = format!(
                    "Verify that this {name} ID belongs to {member}. It will use their Portal permissions."
                );
                let input = TextInput::new("connection-user-id", &s.access.external_id)
                    .width(None)
                    .label(&label)
                    .placeholder(&label)
                    .on_edit(|s: &mut AppState| &mut s.access.external_id)
                    .build(k);
                (
                    "Link account",
                    "Link",
                    col().w_full().gap(12.0).child(note(&help, k)).child(input),
                )
            }
        }
        AccessDialog::InviteLink { url, copied } => {
            let copy = CopyButton::new(url)
                .show_label(true)
                .control_size(ControlSize::Large)
                .copied(*copied)
                .on_copy(|s: &mut AppState, _| {
                    if let ActiveModal::Access(AccessDialog::InviteLink { copied, .. }) =
                        &mut s.modal
                    {
                        *copied = true;
                    }
                })
                .build(k);
            Modal::new("invite-link", "Invite link")
                .width(390.0)
                .child(note(
                    "Send this link privately. It works once and expires in one hour.",
                    k,
                ))
                .child(
                    text(url)
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .truncate()
                        .selectable(true),
                )
                .footer(row().w_full().justify_end().child(copy))
                .build(k, cx, layer);
            return;
        }
        AccessDialog::User { user, role } => {
            let active = user
                .as_ref()
                .is_some_and(|u| u.status == AccountStatus::Active);
            (
                if active { "Manage user" } else { "Invite user" },
                if active {
                    "Save role"
                } else {
                    "Create invite link"
                },
                user_form(s, user.as_ref(), *role, k, &mut menus),
            )
        }
        AccessDialog::Revoke(user) => (
            "Revoke access?",
            "Revoke",
            note(
                &format!(
                    "Sign {} out on every device, unlink their accounts and cancel their invites. Their Portal chats will be kept.",
                    user.name
                ),
                k,
            ),
        ),
        AccessDialog::Publish {
            title, published, ..
        } => {
            if *published {
                (
                    "Unpublish chat?",
                    "Unpublish",
                    note(
                        &format!(
                            "Stop sharing “{title}” through Nako. {} can still search it.",
                            if team_workspace(s) { "The owner" } else { "Owners and admins" }
                        ),
                        k,
                    ),
                )
            } else {
                (
                    "Publish chat?",
                    "Publish",
                    note(
                        &format!(
                            "Everyone signed in can ask Nako about “{title}”, including past and future messages. They can’t control the chat."
                        ),
                        k,
                    ),
                )
            }
        }
        AccessDialog::Snapshot(item) => {
            let target = match item.source {
                SnapshotSource::Doc => format!("the document “{}”", item.title),
                SnapshotSource::Slack => format!(
                    "the entire Slack thread matching “{}” ({})",
                    item.title, item.channel
                ),
            };
            if item.published {
                (
                    "Unpublish copy?",
                    "Unpublish",
                    note(
                        &format!("Stop sharing the saved copy of {target} through Nako."),
                        k,
                    ),
                )
            } else {
                (
                    "Publish a copy?",
                    "Publish",
                    note(
                        &format!(
                            "Everyone signed in can ask Nako about the current text of {target}. Future changes won’t be shared."
                        ),
                        k,
                    ),
                )
            }
        }
    };
    let busy = s.access.busy;
    let destructive = matches!(
        dialog,
        AccessDialog::Revoke(_)
            | AccessDialog::Connection {
                linked_id: Some(_),
                ..
            }
    );
    let danger = crate::theme::danger_submit_kit(k);
    let kit = if destructive { &danger } else { k };
    let phone = is_phone(cx);
    let linking = matches!(
        dialog,
        AccessDialog::Connection {
            linked_id: None,
            ..
        }
    );
    let footer = if phone && !linking && !matches!(dialog, AccessDialog::User { .. }) {
        slide_to_confirm(
            "access-confirm",
            &format!("Slide to {}", action.to_lowercase()),
            busy,
            cx.window_size().0 - MODAL_PADDING * 2.0,
            kit,
            cx,
            submit,
        )
    } else {
        let mut footer = row().w_full().justify_end().gap(8.0);
        if !phone {
            footer = footer.child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Large)
                    .disabled(busy)
                    .on_press(AppState::close_modal)
                    .build(k),
            );
        }
        let missing_name = matches!(dialog, AccessDialog::User { user: None, .. })
            && s.access.invite_name.text.trim().is_empty();
        let action = Button::new(action)
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Large)
            .disabled(
                busy || missing_name || (linking && s.access.external_id.text.trim().is_empty()),
            )
            .on_press(submit)
            .build(kit);
        footer.child(if phone { action.grow(1.0) } else { action })
    };
    Modal::new("access-dialog", title)
        .width(390.0)
        .child(if busy { body.inert() } else { body })
        .footer(
            col()
                .w_full()
                .gap(10.0)
                .children(s.access.error.as_deref().map(|e| inline_error(e, k)))
                .child(footer),
        )
        .build(k, cx, layer);
    layer.append(&mut menus);
}
