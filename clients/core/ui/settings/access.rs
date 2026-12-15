use super::{inline_error, section_heading, setting_row};
use crate::access::{AccessDialog, AccessRequest};
use crate::contracts::{
    AccountStatus, InviteUser, MemberRole, PortalRole, ShareSnapshot, SnapshotSource,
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
    let profile = me.profile.as_deref()?;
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
            .child(section_heading(&format!("{role} · {profile}"), k))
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

pub fn users(s: &AppState, k: &Kit, phone: bool) -> El {
    let mut header = row().w_full().center_y();
    if !phone {
        header = header.child(text("Users").font(k.ty.body_medium).color(k.c.text_base));
    }
    let invite = Button::new("Invite user")
        .variant(ButtonVariant::Submit)
        .icon(&icons::PLUS)
        .disabled(
            s.access.busy
                || s.access
                    .users
                    .as_ref()
                    .is_none_or(|data| data.profiles.is_empty()),
        )
        .on_press(|s: &mut AppState| s.edit_user(None))
        .build(k);
    let mut list = col()
        .w_full()
        .child(header.child(el().grow(1.0)).child(invite));
    if let Some(err) = s.access.error.as_deref() {
        return list.child(inline_error(err, k));
    }
    let Some(data) = &s.access.users else {
        return list.child(skeleton::list_rows(4, true, k));
    };
    if data.profiles.is_empty() {
        let hint = "To invite someone, create a dedicated, unused named profile on the server first. The current profile and profiles with chat history aren’t eligible.";
        list = list.child(note(hint, k).pt(12.0));
    }
    for (idx, user) in data.users.iter().enumerate() {
        let owner = user.role == PortalRole::Owner;
        let name = if user.name.trim().is_empty() {
            &user.profile
        } else {
            &user.name
        };
        let initial = name
            .chars()
            .next()
            .unwrap_or('?')
            .to_uppercase()
            .to_string();
        let title = if owner {
            format!("{name} (you)")
        } else {
            name.clone()
        };
        let meta = if user.status == AccountStatus::Active {
            user.profile.clone()
        } else {
            format!("{} · {}", user.profile, user.status.as_str())
        };
        let mut item = row()
            .key(format!("user-{}", user.profile))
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
            .child(two_lines(&title, &meta, k))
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
                .label(format!("Manage {}", user.profile))
                .focusable(true)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| s.edit_user(Some(&user)))
                .child(icon(&icons::CHEVRON_RIGHT, 15.0).color(k.c.icon_muted))
        };
        list = list.child(item);
    }
    list
}

pub fn context(s: &AppState, k: &Kit) -> El {
    let a = &s.access;
    let mut list = col().w_full().gap(10.0);
    if s.me
        .as_ref()
        .is_some_and(|me| matches!(me.role, Some(PortalRole::Owner | PortalRole::Admin)))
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
            "Everyone signed in can ask Nako about published chats, including future messages. Owners and admins can also search unpublished chats.",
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
        let meta = format!("{} · {}", chat.profile, format_datetime(chat.started_at));
        list = list.child(publication_row(
            title,
            &meta,
            chat.published,
            AccessDialog::Publish {
                title: format!("{title} · {}", chat.profile),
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
        let meta = format!("{} · {source}", item.profile);
        list = list.child(publication_row(
            &item.title,
            &meta,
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
    profile: &str,
    status: Option<AccountStatus>,
    role: MemberRole,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let mut body = col().w_full().gap(12.0);
    if status.is_none() {
        let options: Vec<_> = s
            .access
            .users
            .iter()
            .flat_map(|data| &data.profiles)
            .map(|name| ComboboxOption::new(name, name))
            .collect();
        let picker = dropdown(
            k,
            "invite-profile",
            "Profile",
            Some(profile),
            &s.access.profile_picker,
            &options,
            |s: &mut AppState| &mut s.access.profile_picker,
        )
        .configure(|menu| {
            menu.on_choose(|s: &mut AppState, id, _| {
                if let ActiveModal::Access(AccessDialog::User { profile, .. }) = &mut s.modal {
                    *profile = id.to_owned();
                }
            })
        })
        .build(k, layer);
        body = body.child(setting_row("Profile", k, picker));
    } else {
        body = body.child(super::kv_row("Profile", profile, k));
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
        MemberRole::Admin => {
            "Can search and publish everyone’s context, but can’t manage users, profiles or gateway settings."
        }
        MemberRole::User => "Can search their own context and anything published to everyone.",
    };
    body = body
        .child(setting_row("Role", k, picker))
        .child(note(scope, k));
    if status == Some(AccountStatus::Revoked) {
        body = body.child(note(
            "Only invite the same person again. They’ll regain access to this profile’s chat history.",
            k,
        ));
    }
    if status == Some(AccountStatus::Invited) {
        body = body.child(note(
            "Creating another link cancels the previous invite.",
            k,
        ));
    }
    if matches!(status, Some(AccountStatus::Invited | AccountStatus::Active)) {
        let profile = profile.to_owned();
        body = body.child(
            Button::new("Revoke access")
                .variant(ButtonVariant::Ghost)
                .icon(&icons::TRASH)
                .on_press(move |s: &mut AppState| {
                    s.modal = ActiveModal::Access(AccessDialog::Revoke(profile.clone()))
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
    let request = match dialog.clone() {
        AccessDialog::User {
            profile,
            status: Some(AccountStatus::Active),
            role,
        } => AccessRequest::Role(profile, role),
        AccessDialog::User { profile, role, .. } => {
            AccessRequest::Invite(InviteUser { profile, role })
        }
        AccessDialog::Revoke(profile) => AccessRequest::Revoke(profile),
        AccessDialog::Publish {
            session, published, ..
        } => AccessRequest::Publish(session, !published),
        AccessDialog::Snapshot(item) => AccessRequest::Share(ShareSnapshot {
            source: item.source,
            profile: item.profile,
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
        AccessDialog::User {
            profile,
            role,
            status,
        } => {
            let active = *status == Some(AccountStatus::Active);
            (
                if active { "Manage user" } else { "Invite user" },
                if active {
                    "Save role"
                } else {
                    "Create invite link"
                },
                user_form(s, profile, *status, *role, k, &mut menus),
            )
        }
        AccessDialog::Revoke(profile) => (
            "Revoke access?",
            "Revoke",
            note(
                &format!(
                    "Sign {profile} out on every device and cancel their invites. Their chats will be kept."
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
                            "Stop sharing “{title}” through Nako. Owners and admins can still search it."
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
                SnapshotSource::Doc => format!("the document “{}” ({})", item.title, item.profile),
                SnapshotSource::Slack => format!(
                    "the entire Slack thread matching “{}” ({} · {})",
                    item.title, item.profile, item.channel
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
    let revoke = matches!(dialog, AccessDialog::Revoke(_));
    let danger = crate::theme::danger_submit_kit(k);
    let kit = if revoke { &danger } else { k };
    let phone = is_phone(cx);
    let footer = if phone && !matches!(dialog, AccessDialog::User { .. }) {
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
        let action = Button::new(action)
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Large)
            .disabled(busy)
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
