use crate::backend::BackendCmd;
use crate::icons;
use crate::model::{ChatGroup, SessionRow, partition_sidebar};
use crate::state::{ActiveRoute, AppState};
use crate::theme::NakoColors;
use crate::ui::avatar_el;
use rune::{Color, Cx, El, ScrollSpec, col, el, icon, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, TextInput, scroll_bar};

pub const SIDEBAR_WIDTH: f32 = 264.0;

pub fn view(s: &AppState, k: &Kit, c: &NakoColors, cx: &mut Cx<AppState>) -> El {
    let insets = cx.chrome_insets();
    let top_pad = if insets.height > 0.0 {
        insets.height.max(36.0) - 24.0
    } else {
        10.0
    };

    // Header row: Avatar + "Nako" + New Chat + Search + Collapse
    let mut header = row()
        .key("sidebar-header")
        .w_full()
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(8.0)
        .window_drag();
    if insets.leading > 0.0 {
        header = header.pt(top_pad + 18.0);
    }

    header = header
        .child(avatar_el(s, 22.0))
        .child(text("Nako").font(k.ty.body_medium).color(c.fg).grow(1.0))
        .child(
            IconButton::new(&icons::PLUS)
                .variant(IconButtonVariant::Ghost)
                .label("New chat")
                .on_press_tx(|s: &mut AppState, tx| s.open_new_chat(tx))
                .build(k),
        )
        .child(
            IconButton::new(&icons::SEARCH)
                .variant(IconButtonVariant::Ghost)
                .label("Search chats")
                .on_press(|s: &mut AppState| s.open_search())
                .build(k),
        )
        .child(
            IconButton::new(&icons::SIDEBAR_LEFT)
                .variant(IconButtonVariant::Ghost)
                .label("Hide sidebar")
                .on_press(|s: &mut AppState| s.toggle_sidebar())
                .build(k),
        );

    let filter_box = el().w_full().px(10.0).pb(6.0).child(
        TextInput::new(&s.sidebar_filter)
            .width(None)
            .placeholder("Filter chats...")
            .label("Filter chats")
            .on_edit(|s: &mut AppState| &mut s.sidebar_filter)
            .build(k),
    );

    let open_id = match &s.route {
        ActiveRoute::Chat(id) => Some(id.as_str()),
        ActiveRoute::NewChat => None,
    };

    let sections = partition_sidebar(&s.sessions, &s.sidebar_filter.text);
    let mut list = col().w_full().gap(4.0).px(8.0).pb(12.0);

    if let Some(inbox) = sections.inbox {
        list = list.child(inbox_row(inbox, open_id == Some(inbox.id.as_str()), k, c));
    }

    if !sections.pinned.is_empty() {
        list = list.child(section_label("PINNED", k, c));
        for r in &sections.pinned {
            list = list.child(chat_row(s, r, open_id == Some(r.id.as_str()), k, c));
        }
    }

    for (group, rows) in sections.groups {
        list = list.child(group_block(s, &group, &rows, open_id, k, c));
    }

    if !sections.ungrouped.is_empty() {
        if !sections.pinned.is_empty() {
            list = list.child(section_label("CHATS", k, c));
        }
        for r in sections.ungrouped {
            list = list.child(chat_row(s, r, open_id == Some(r.id.as_str()), k, c));
        }
    }

    if !s.sessions_loaded && !s.demo_mode {
        list = list.child(
            el().px(8.0).py(12.0).child(
                text("Loading chats...")
                    .font(k.ty.text_small)
                    .color(c.muted_fg),
            ),
        );
    } else if s.sessions.is_empty() {
        list = list.child(
            el().px(8.0)
                .py(12.0)
                .child(text("No chats yet").font(k.ty.text_small).color(c.muted_fg)),
        );
    }

    let viewport = col()
        .key("sidebar-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(list);

    let scroller = scroll_bar(k, "sidebar-scroll-area", "sidebar-scroll", viewport)
        .grow(1.0)
        .min_h(0.0)
        .w_full();

    col()
        .key("sidebar")
        .w(SIDEBAR_WIDTH)
        .h_full()
        .min_h(0.0)
        .fill(c.sidebar)
        .border_sides([0.0, 1.0, 0.0, 0.0], c.border)
        .child(header)
        .child(filter_box)
        .child(scroller)
        .child(footer(s, k, c))
}

fn section_label(label: &str, k: &Kit, c: &NakoColors) -> El {
    el().px(8.0)
        .py(4.0)
        .pt(8.0)
        .child(text(label).font(k.ty.small_medium).color(c.faint_fg))
}

fn inbox_row(r: &SessionRow, selected: bool, k: &Kit, c: &NakoColors) -> El {
    let id = r.id.clone();
    let has_unread = r.unread.unwrap_or(false) || (r.finished.unwrap_or(false) && !selected);
    let mut item = row()
        .key(format!("sb-{}", r.id))
        .role("button")
        .label("Notifications")
        .focusable(true)
        .w_full()
        .center_y()
        .gap(8.0)
        .px(8.0)
        .py(7.0)
        .radius(8.0)
        .fill(if selected {
            c.accent_surface
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(c.hover)
        .on_press_tx(move |s: &mut AppState, tx| s.open_session(id.clone(), tx))
        .child(icon(&icons::BELL, 14.0).color(c.muted_fg))
        .child(
            text("Notifications")
                .font(k.ty.ui_medium)
                .color(c.fg)
                .grow(1.0)
                .truncate(),
        );
    if has_unread {
        item = item.child(dot(c.status_unread));
    }
    item
}

fn group_block(
    s: &AppState,
    group: &ChatGroup,
    rows: &[&SessionRow],
    open_id: Option<&str>,
    k: &Kit,
    c: &NakoColors,
) -> El {
    let folded = s.folded_groups.contains(&group.id);
    let swatch = c.group_color(&group.color);
    let gid = group.id.clone();

    let needs_attention = rows.iter().any(|r| {
        matches!(r.status.as_deref(), Some("needs you") | Some("failed"))
            || r.group_status.as_deref() == Some("needs_you")
    });
    let working = rows.iter().any(|r| {
        r.status.as_deref() == Some("working") || r.group_status.as_deref() == Some("working")
    });
    let unread = rows
        .iter()
        .any(|r| r.finished.unwrap_or(false) && open_id != Some(r.id.as_str()));

    let mut header = row()
        .key(format!("grp-hdr-{}", group.id))
        .role("button")
        .label(format!("Group {}", group.name))
        .focusable(true)
        .w_full()
        .center_y()
        .gap(6.0)
        .px(8.0)
        .py(5.0)
        .pt(8.0)
        .radius(6.0)
        .hover_fill(c.hover)
        .on_press(move |s: &mut AppState| {
            if !s.folded_groups.remove(&gid) {
                s.folded_groups.insert(gid.clone());
            }
        })
        .child(
            icon(
                if folded {
                    &icons::CHEVRON_RIGHT
                } else {
                    &icons::CHEVRON_DOWN
                },
                12.0,
            )
            .color(c.faint_fg),
        )
        .child(el().size(8.0, 8.0).radius(4.0).fill(swatch))
        .child(
            text(&group.name)
                .font(k.ty.small_medium)
                .color(c.muted_fg)
                .grow(1.0)
                .truncate(),
        );

    if folded {
        if needs_attention {
            header = header.child(dot(c.status_needs_you));
        } else if working {
            header = header.child(dot(c.status_working));
        } else if unread {
            header = header.child(dot(c.status_unread));
        }
    }

    let mut block = col()
        .key(format!("grp-{}", group.id))
        .w_full()
        .gap(2.0)
        .child(header);
    if !folded {
        let mut inner = col()
            .w_full()
            .gap(2.0)
            .pl(10.0)
            .border_sides([0.0, 0.0, 0.0, 2.0], swatch.alpha(0.35));
        for r in rows {
            inner = inner.child(chat_row(s, r, open_id == Some(r.id.as_str()), k, c));
        }
        block = block.child(inner);
    }
    block
}

fn chat_row(s: &AppState, r: &SessionRow, selected: bool, k: &Kit, c: &NakoColors) -> El {
    let id = r.id.clone();
    let menu_open = s.actions_menu_session.as_deref() == Some(r.id.as_str());
    let title = if r.title.trim().is_empty() {
        "New chat"
    } else {
        r.title.as_str()
    };

    let mut main_row = row()
        .key(format!("sb-row-{}", r.id))
        .role("button")
        .label(title)
        .focusable(true)
        .w_full()
        .center_y()
        .gap(6.0)
        .px(8.0)
        .py(7.0)
        .radius(8.0)
        .fill(if selected || menu_open {
            c.accent_surface
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(c.hover)
        .on_press_tx(move |s: &mut AppState, tx| s.open_session(id.clone(), tx))
        .child(
            text(title)
                .font(k.ty.ui)
                .color(if selected { c.fg } else { c.fg.alpha(0.88) })
                .grow(1.0)
                .truncate(),
        );

    if let Some(status_dot) = status_dot(r, selected, c) {
        main_row = main_row.child(status_dot);
    }

    if selected || menu_open {
        let mid = r.id.clone();
        main_row = main_row.child(
            el().key(format!("sb-more-{}", r.id))
                .role("button")
                .label("Chat actions")
                .size(20.0, 20.0)
                .radius(4.0)
                .center()
                .hover_fill(c.border_strong)
                .on_press(move |s: &mut AppState| {
                    if s.actions_menu_session.as_deref() == Some(mid.as_str()) {
                        s.actions_menu_session = None;
                    } else {
                        s.actions_menu_session = Some(mid.clone());
                    }
                })
                .child(text("...").font(k.ty.small).color(c.muted_fg)),
        );
    }

    if !menu_open {
        return main_row;
    }

    let id_pin = r.id.clone();
    let pinned = r.is_pinned();
    let id_ren = r.id.clone();
    let id_arc = r.id.clone();

    let bar = row()
        .key(format!("sb-act-{}", r.id))
        .w_full()
        .gap(4.0)
        .px(6.0)
        .py(4.0)
        .radius(6.0)
        .fill(c.secondary)
        .child(mini_action(
            if pinned { "Unpin" } else { "Pin" },
            &icons::PIN,
            k,
            c,
            move |s: &mut AppState| {
                s.actions_menu_session = None;
                s.send_cmd(BackendCmd::PinSession {
                    session: id_pin.clone(),
                    pinned: !pinned,
                });
            },
        ))
        .child(mini_action(
            "Rename",
            &icons::PENCIL,
            k,
            c,
            move |s: &mut AppState| {
                s.start_rename(id_ren.clone());
            },
        ))
        .child(mini_action(
            "Archive",
            &icons::ARCHIVE,
            k,
            c,
            move |s: &mut AppState| {
                s.actions_menu_session = None;
                s.send_cmd(BackendCmd::ArchiveSession {
                    session: id_arc.clone(),
                    archived: true,
                });
            },
        ));

    col().w_full().gap(3.0).child(main_row).child(bar)
}

fn mini_action(
    label: &'static str,
    glyph: &'static rune::Icon,
    k: &Kit,
    c: &NakoColors,
    on_press: impl Fn(&mut AppState) + 'static,
) -> El {
    row()
        .role("button")
        .label(label)
        .focusable(true)
        .center_y()
        .gap(4.0)
        .px(6.0)
        .py(4.0)
        .radius(5.0)
        .hover_fill(c.hover)
        .on_press(on_press)
        .child(icon(glyph, 12.0).color(c.muted_fg))
        .child(text(label).font(k.ty.small).color(c.muted_fg))
}

fn status_dot(r: &SessionRow, selected: bool, c: &NakoColors) -> Option<El> {
    match r.status.as_deref() {
        Some("working") => return Some(dot(c.status_working)),
        Some("needs you") => return Some(dot(c.status_needs_you)),
        Some("failed") => return Some(dot(c.status_failed)),
        _ => {}
    }
    match r.group_status.as_deref() {
        Some("needs_you") => return Some(dot(c.status_needs_you)),
        Some("working") => return Some(dot(c.status_working)),
        Some("waiting") => return Some(dot(c.status_waiting)),
        _ => {}
    }
    if r.finished.unwrap_or(false) && !selected {
        return Some(dot(c.status_unread));
    }
    None
}

fn dot(color: Color) -> El {
    el().size(7.0, 7.0).radius(3.5).fill(color)
}

fn footer(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let conn_color = if !s.connected {
        c.destructive
    } else if !s.linked {
        c.status_needs_you
    } else {
        c.status_online
    };

    let version_str = s
        .agent
        .as_ref()
        .map(|a| format!("v{} · rune", a.version))
        .unwrap_or_else(|| "rune canary".to_owned());

    let settings_url = format!("{}/#/settings", s.origin_str());

    row()
        .key("sidebar-footer")
        .w_full()
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(8.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], c.border)
        .child(dot(conn_color))
        .child(
            text(version_str)
                .font(k.ty.small)
                .color(c.muted_fg)
                .grow(1.0)
                .truncate(),
        )
        .child(
            IconButton::new(&icons::SUN_MOON)
                .variant(IconButtonVariant::Ghost)
                .label(s.config.theme.label())
                .on_press(|s: &mut AppState| s.cycle_theme())
                .build(k),
        )
        .child(
            IconButton::new(&icons::SETTINGS)
                .variant(IconButtonVariant::Ghost)
                .label("Open settings in browser")
                .on_press_tx(move |_: &mut AppState, tx| {
                    let _ = tx.open_url(&settings_url);
                })
                .build(k),
        )
}
