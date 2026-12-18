use super::chat_files::{self, media_strip};
use crate::backend::BackendCmd;
use crate::icons;
use crate::links::{self, PortalTarget, RefLookup};
use crate::model::{
    ChatGroup, HistoryMessage, Live, LiveTail, LiveTailItem, PortalRequest, ToolStep,
    TranscriptBlock, build_live_tail, build_transcript_blocks, format_time,
    merge_history_with_sent, pending_sending, split_user_media,
};
use crate::state::{ActivePopover, ActiveRoute, AppState};
use crate::theme::{group_color, user_bubble};
use crate::ui::{page_header, skeleton};
use nako_rune_ui::TextInput;
use rune::{
    Color, Cx, Easing, El, Link, LinkPaint, LoopSpec, PillStyle, Pixels, ScrollSpec, Span,
    TextStyle, col, el, icon, rich, row, text,
};
use rune_kit::markdown::{Block as MdBlock, Inline as MdInline, Style as MdStyle};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, Collapsible, ControlSize, CopyButton, FindBar,
    FindBarAppearance, IconButton, IconButtonVariant, Kit, Markdown, MarkdownStyle, Placement,
    Popover, Spinner, TextRole, scroll_bar,
};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

const APPROVAL_LABELS: &[(&str, &str)] = &[
    ("once", "Allow once"),
    ("thread_read", "Always allow this read in thread"),
    ("session", "Allow this session"),
    ("always", "Always allow"),
    ("deny", "Deny"),
];

pub fn header(
    s: &AppState,
    k: &Kit,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let title = match &s.route {
        ActiveRoute::NewChat => "New chat".to_owned(),
        ActiveRoute::Chat(id) => s
            .current
            .as_ref()
            .filter(|cur| &cur.session == id)
            .map(|cur| cur.title.clone())
            .filter(|t| !t.is_empty())
            .or_else(|| {
                s.sessions
                    .iter()
                    .find(|r| &r.id == id)
                    .map(|r| r.title.clone())
            })
            .unwrap_or_else(|| "Chat".to_owned()),
        ActiveRoute::Settings(page) => format!("Settings · {}", page.label()),
        ActiveRoute::Desktops => "Desktops".to_owned(),
        ActiveRoute::Requests => "Requests".to_owned(),
        ActiveRoute::Docs => "Docs".to_owned(),
    };

    let open_in_browser_url = match &s.route {
        ActiveRoute::Chat(id) => format!("{}/#/c/{id}", s.origin_str()),
        ActiveRoute::NewChat => format!("{}/#/new", s.origin_str()),
        ActiveRoute::Settings(_) => format!("{}/#/settings", s.origin_str()),
        ActiveRoute::Desktops => format!("{}/#/desktops", s.origin_str()),
        ActiveRoute::Requests => format!("{}/#/requests", s.origin_str()),
        ActiveRoute::Docs => format!("{}/#/docs", s.origin_str()),
    };

    let mut trailing = Vec::new();
    if let ActiveRoute::Chat(ref id) = s.route {
        if let Some(group) = s.current_session_group() {
            let lead = s
                .group_overviews
                .get(&group.id)
                .and_then(|ov| ov.lead_session.as_deref())
                .or(group.lead_session.as_deref())
                .filter(|l| !l.is_empty());
            if let Some(lead_id) = lead
                && lead_id != id.as_str()
            {
                trailing.push(group_back_chip(group, lead_id, k));
            }
        }
        if s.owner()
            && cx.window_size().0 < super::BOTH_SIDEBARS_WIDTH
            && (!s.chat_files.is_empty()
                || !s.chat_desktops().is_empty()
                || s.current
                    .as_ref()
                    .is_some_and(|c| c.older_cursor().is_some()))
        {
            trailing.push(chat_files::trigger(s, k, cx));
        }
        if !s.processes.is_empty() {
            trailing.push(processes_popover(s, id, k, cx, layer));
        }

        trailing.push(
            IconButton::new(&icons::SEARCH)
                .variant(IconButtonVariant::Ghost)
                .pressed(s.chat_find_open)
                .label("Find in chat")
                .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                    s.chat_find_open = !s.chat_find_open;
                    s.chat_find_idx = 0;
                    if s.chat_find_open {
                        tx.focus_when_shown("chat-find-input", true);
                    }
                })
                .build(k)
                .key("chat-header-find"),
        );

        if let Some(chat) = s.current.as_ref().filter(|chat| chat.session == *id)
            && let Some(published) = chat.published
        {
            let session = id.clone();
            let title = chat.title.clone();
            trailing.push(
                IconButton::new(if published { &icons::EYE } else { &icons::EYE_OFF })
                    .variant(IconButtonVariant::Ghost)
                    .label(if published { "Unpublish chat context" } else { "Publish chat context" })
                    .pressed(published)
                    .on_press(move |s: &mut AppState| {
                        s.access.error = None;
                        s.modal = crate::state::ActiveModal::Access(crate::access::AccessDialog::Publish {
                            session: session.clone(), title: title.clone(), published,
                        });
                    })
                    .build(k)
                    .key("chat-header-publish"),
            );
        }
        if super::is_phone(cx) {
            trailing.push(chat_actions(s, open_in_browser_url, k, layer));
            return page_header("chat-header", title, s, k, cx, trailing);
        }
        trailing.push(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::Ghost)
                .label("Refresh chat")
                .on_press(refresh_chat)
                .build(k)
                .key("chat-header-refresh"),
        );
    }

    let viewport = cx.window_size().0;
    if s.files_wide(viewport) && !s.files_open(viewport) {
        trailing.push(chat_files::trigger(s, k, cx));
    }

    trailing.push(
        IconButton::new(&icons::EXTERNAL)
            .variant(IconButtonVariant::Ghost)
            .label("Open in browser")
            .on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
                let _ = tx.open_url(&open_in_browser_url);
            })
            .build(k)
            .key("chat-header-open"),
    );

    page_header("chat-header", title, s, k, cx, trailing)
}

fn refresh_chat(s: &mut AppState) {
    s.close_popovers();
    if let ActiveRoute::Chat(id) = s.route.clone() {
        s.refresh_session(id.clone());
        s.ensure_group_overview(true);
        s.send_cmd(BackendCmd::LoadProcesses { session: id });
    }
}

fn chat_actions(s: &AppState, url: String, k: &Kit, layer: &mut Vec<El>) -> El {
    let action = |label: &'static str, glyph: &'static rune::Icon| {
        row()
            .w_full()
            .h(44.0)
            .px(12.0)
            .center_y()
            .gap(10.0)
            .radius(8.0)
            .role("button")
            .focusable(true)
            .label(label)
            .hover_fill(k.c.hover)
            .child(icon(glyph, 16.0).color(k.c.icon_muted))
            .child(text(label).font(k.ty.ui).color(k.c.text_base))
    };
    Popover::new("chat-actions")
        .trigger(
            IconButton::new(&icons::MORE)
                .variant(IconButtonVariant::Ghost)
                .label("More")
                .on_press(|s: &mut AppState| {
                    let open = s.popover == ActivePopover::ChatActions;
                    s.close_popovers();
                    if !open {
                        s.popover = ActivePopover::ChatActions;
                    }
                })
                .build(k)
                .key("chat-more"),
        )
        .open(s.popover == ActivePopover::ChatActions)
        .placement(Placement::BottomEnd)
        .width(194.0)
        .padding(5.0)
        .on_close(AppState::close_popovers)
        .child(
            action("Refresh chat", &icons::REFRESH)
                .key("chat-header-refresh")
                .on_press(refresh_chat),
        )
        .child(
            action("Open in browser", &icons::EXTERNAL)
                .key("chat-header-open")
                .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                    s.close_popovers();
                    let _ = tx.open_url(&url);
                }),
        )
        .build(k, layer)
}

/// Quiet one-click header back-link shown only inside child/worker threads of a group.
fn group_back_chip(group: &ChatGroup, lead_session: &str, k: &Kit) -> El {
    let target = lead_session.to_owned();
    row()
        .key("group-back-chip")
        .role("button")
        .label(format!("Back to {} main chat", group.name))
        .focusable(true)
        .h(28.0)
        .max_w(220.0)
        .center_y()
        .gap(6.0)
        .px(8.0)
        .radius(6.0)
        .hover_fill(k.c.hover)
        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| s.open_session(target.clone(), tx))
        .child(icon(&icons::ARROW_UP, 12.0).color(k.c.icon_muted))
        .child(
            el().size(6.0, 6.0)
                .radius(3.0)
                .fill(group_color(&group.color)),
        )
        .child(
            text(&group.name)
                .font(k.ty.small_medium)
                .color(k.c.text_muted)
                .truncate(),
        )
}

/// Compact scrollable transcript used inside Stage 3 of the composer group dock.
pub(super) fn render_mini_transcript(
    s: &AppState,
    session_id: &str,
    messages: &[HistoryMessage],
    live: Option<&Live>,
    running: bool,
    reduced_motion: bool,
    k: &Kit,
) -> El {
    let blocks = build_transcript_blocks(messages, &[]);
    let refs = Rc::new(RefLookup::from_state(s).with_files(session_id, &blocks));
    let mut stream = col().w_full().gap(12.0).px(14.0).py(10.0);
    for block in blocks {
        stream = stream.child(render_block(s, session_id, block, None, &refs, false, k));
    }
    if let Some(live) = live {
        let live_tail = build_live_tail(messages, live, running);
        if !live_tail.is_empty() {
            stream = stream.child(render_live_turn(
                s,
                session_id,
                &live_tail,
                k.c.layer_01,
                reduced_motion,
                &refs,
                false,
                k,
            ));
        }
    }
    let viewport = col()
        .key("group-mini-scroll")
        .w_full()
        .h(260.0)
        .scroll(ScrollSpec::stick_bottom())
        .child(stream);
    scroll_bar(k, "group-mini-scroll-area", "group-mini-scroll", viewport)
        .w_full()
        .h(260.0)
}

fn processes_popover(
    s: &AppState,
    session_id: &str,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let open = matches!(s.popover, ActivePopover::Processes);
    let running_count = s.processes.iter().filter(|p| p.running).count();
    let label = if running_count > 0 {
        format!("{running_count} running")
    } else {
        format!("{} jobs", s.processes.len())
    };
    let trigger = row()
        .key("processes-trigger")
        .role("button")
        .label("Background processes")
        .focusable(true)
        .center_y()
        .gap(5.0)
        .px(8.0)
        .py(4.0)
        .radius(999.0)
        .fill(k.c.layer_02)
        .border(1.0, k.c.border_base)
        .hover_fill(k.c.hover)
        .on_press(|s: &mut AppState| {
            let next = !matches!(s.popover, ActivePopover::Processes);
            s.close_popovers();
            if next {
                s.popover = ActivePopover::Processes;
            }
        })
        .child(icon(&icons::TERMINAL, 12.0).color(if running_count > 0 {
            k.c.icon_accent
        } else {
            k.c.icon_muted
        }))
        .child(text(label).font(k.ty.small).color(k.c.text_base));

    let mut list = col().w_full().max_h(260.0).gap(6.0).scroll(ScrollSpec::default());
    for proc in &s.processes {
        let sid = session_id.to_owned();
        let pid = proc.id.clone();
        let dot_color = if proc.running {
            k.c.bg_accent
        } else if proc.exit_code.unwrap_or(0) == 0 {
            k.c.success.icon
        } else {
            k.c.danger.icon
        };
        list = list.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .px(8.0)
                .py(6.0)
                .radius(6.0)
                .fill(k.c.layer_02)
                .child(el().size(7.0, 7.0).radius(3.5).fill(dot_color))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(&proc.command).font(k.ty.mono).color(k.c.text_base).truncate())
                        .child(
                            text(if proc.running {
                                "running".to_owned()
                            } else {
                                format!("exit {}", proc.exit_code.unwrap_or(0))
                            })
                            .font(k.ty.small)
                            .color(k.c.text_muted),
                        ),
                )
                .child(
                    Button::new("Log")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.close_popovers();
                            s.send_cmd(BackendCmd::LoadProcessLog {
                                session: sid.clone(),
                                process_id: pid.clone(),
                            });
                        })
                        .build(k),
                ),
        );
    }

    let pop_w = (cx.window_size().0 - 24.0).clamp(220.0, 340.0);
    Popover::new("processes-popover")
        .trigger(trigger)
        .open(open)
        .placement(Placement::BottomEnd)
        .width(pop_w)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(list)
        .build(k, layer)
}

pub fn body(s: &AppState, k: &Kit, cx: &Cx<AppState>, _layer: &mut Vec<El>) -> El {
    let phone = super::is_phone(cx);
    let mut outer = col().grow(1.0).min_h(0.0).w_full();

    if let Some(ref err) = s.banner_error {
        outer = outer.child(
            row()
                .key("error-banner")
                .w_full()
                .center_y()
                .gap(8.0)
                .px(16.0)
                .py(8.0)
                .fill(k.c.danger.bg)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.danger.border)
                .child(
                    text(err)
                        .font(k.ty.text_small)
                        .color(k.c.danger.fg)
                        .grow(1.0)
                        .wrap(),
                )
                .child(
                    IconButton::new(&icons::CLOSE)
                        .variant(IconButtonVariant::Ghost)
                        .label("Dismiss error")
                        .on_press(|s: &mut AppState| s.banner_error = None)
                        .build(k),
                ),
        );
    }

    if s.chat_find_open && matches!(s.route, ActiveRoute::Chat(_)) {
        outer = outer.child(chat_find_bar(s, k));
    }

    match &s.route {
        // On wide screens the shell draws the greeting next to the composer; only the error banner
        // stays up here.
        ActiveRoute::NewChat if !phone => outer.grow(0.0),
        ActiveRoute::NewChat => outer.child(empty_new_chat(s, k, true, phone)),
        ActiveRoute::Chat(id) => {
            if let Some(cur) = s.current.as_ref().filter(|cur| &cur.session == id) {
                outer
                    .child(transcript_view(
                        s,
                        cur,
                        k,
                        phone,
                        cx.is_reduced_motion() || cx.system_reduced_motion(),
                    ))
                    .on_layout(|s: &mut AppState, r| s.desktops.chat_bottom = r[1] + r[3])
            } else if s.loading_session {
                let pad_x = if phone { 12.0 } else { 24.0 };
                outer.child(
                    col()
                        .key("chat-loading-skeleton")
                        .grow(1.0)
                        .min_h(0.0)
                        .w_full()
                        .items_center()
                        .clip_soft(0.0)
                        .child(
                            col()
                                .w_full()
                                .max_w(780.0)
                                .px(pad_x)
                                .py(16.0)
                                .child(skeleton::turn_skeletons(3, k)),
                        ),
                )
            } else {
                outer.child(empty_new_chat(s, k, true, phone))
            }
        }
        ActiveRoute::Settings(_) | ActiveRoute::Desktops | ActiveRoute::Requests | ActiveRoute::Docs => outer,
    }
}

fn count_chat_matches(s: &AppState) -> usize {
    let q = s.chat_find_input.text.trim().to_ascii_lowercase();
    if q.is_empty() {
        return 0;
    }
    let Some(ref cur) = s.current else {
        return 0;
    };
    cur.messages
        .iter()
        .filter(|m| match m {
            crate::model::HistoryMessage::User { text, .. }
            | crate::model::HistoryMessage::Assistant { text, .. } => {
                text.to_ascii_lowercase().contains(&q)
            }
            crate::model::HistoryMessage::Tool { name, context, .. } => {
                name.to_ascii_lowercase().contains(&q)
                    || context
                        .as_deref()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .contains(&q)
            }
        })
        .count()
}

fn chat_find_bar(s: &AppState, k: &Kit) -> El {
    let total = count_chat_matches(s);
    let active = (total > 0).then(|| s.chat_find_idx % total);
    FindBar::new(&s.chat_find_input)
        .appearance(FindBarAppearance::Inline)
        .placeholder("Find in chat...")
        .label("Find in chat")
        .input_key("chat-find-input")
        .matches(active, total)
        .on_edit(|s: &mut AppState| &mut s.chat_find_input)
        .on_change(|s: &mut AppState, _| s.chat_find_idx = 0)
        .on_step(|s: &mut AppState, forward, _| {
            let count = count_chat_matches(s);
            if count > 0 {
                s.chat_find_idx = if forward {
                    (s.chat_find_idx + 1) % count
                } else if s.chat_find_idx == 0 {
                    count - 1
                } else {
                    s.chat_find_idx - 1
                };
            }
        })
        .on_close(|s: &mut AppState, _| s.chat_find_open = false)
        .build(k)
        .key("chat-find-bar")
}

fn part_of_day(hour: u32) -> &'static str {
    match hour {
        0..=4 => "evening",
        5..=11 => "morning",
        12..=17 => "afternoon",
        _ => "evening",
    }
}

/// The new-chat greeting: "good <part of day>, <name>" in the serif
/// face, the part of day in pink italics. `grow` lets it fill the space above the composer on
/// phones; on wide screens it sits right above the composer.
pub fn empty_new_chat(s: &AppState, k: &Kit, grow: bool, phone: bool) -> El {
    use chrono::Timelike;
    let part = part_of_day(chrono::Local::now().hour());
    let name =
        s.me.as_ref()
            .and_then(|m| m.name.as_deref())
            .map(str::trim)
            .filter(|n| !n.is_empty());
    let greeting = match name {
        Some(n) => format!("good {part}, {n}"),
        None => format!("good {part}"),
    };
    let start = "good ".len();
    let size = if phone { 40.0 } else { 46.0 };
    let font = TextStyle {
        family: rune::Family::Named("Instrument Serif"),
        line_height: size * 1.1,
        tracking: -size * 0.01,
        ..TextStyle::new(size, 400.0)
    };
    let title = rich(
        greeting,
        vec![Span::new(start, start + part.len()).italic().color(k.c.bg_accent)],
    )
    .font(font)
    .color(k.c.text_base);

    let mut c = col()
        .key("empty-chat")
        .w_full()
        .center()
        .px(16.0)
        .child(title);
    if grow {
        c = c.grow(1.0);
    } else {
        c = c.pb(28.0);
    }
    c
}

fn transcript_view(
    s: &AppState,
    cur: &crate::model::OpenSession,
    k: &Kit,
    phone: bool,
    reduced_motion: bool,
) -> El {
    let notes = s
        .command_notes
        .get(&cur.session)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let shown_messages = merge_history_with_sent(&cur.messages, &s.outbox, &s.sent_images, &cur.session);
    let blocks = build_transcript_blocks(&shown_messages, notes);
    let find_q = if s.chat_find_open {
        let q = s.chat_find_input.text.trim().to_ascii_lowercase();
        (!q.is_empty()).then_some(q)
    } else {
        None
    };

    let pad_x = if phone { 12.0 } else { 24.0 };
    let mut stream = col().w_full().max_w(780.0).gap(16.0).px(pad_x).py(16.0);

    if let Some(before) = cur.older_cursor() {
        let sentinel_key = format!("older-sentinel-{}-{before}", cur.session);
        stream = stream.child(
            col()
                .key(sentinel_key)
                .no_scroll_anchor()
                .w_full()
                .on_visible(|s: &mut AppState, visible, _| {
                    if visible {
                        s.load_older();
                    }
                })
                .on_press(|s: &mut AppState| s.load_older())
                .child(skeleton::turn_skeletons(2, k)),
        );
    }

    if let Some(ref moved) = cur.moved_to {
        let next_id = moved.clone();
        stream = stream.child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .px(12.0)
                .py(8.0)
                .radius(10.0)
                .fill(k.c.layer_02)
                .child(
                    text("This chat continued in a fresh thread.")
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                )
                .child(
                    Button::new("Open thread")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                            s.open_session(next_id.clone(), tx)
                        })
                        .build(k),
                ),
        );
    }

    let refs = Rc::new(RefLookup::from_state(s).with_files(&cur.session, &blocks));

    for block in blocks {
        stream = stream.child(render_block(
            s,
            &cur.session,
            block,
            find_q.as_deref(),
            &refs,
            phone,
            k,
        ));
    }

    let live_tail = build_live_tail(&shown_messages, &s.live, cur.running);
    if !live_tail.is_empty() {
        stream = stream.child(render_live_turn(
            s,
            &cur.session,
            &live_tail,
            k.c.bg_base,
            reduced_motion,
            &refs,
            phone,
            k,
        ));
    }

    if let Some(ref queued) = cur.queued {
        let can_steer = cur.running
            && s.owner()
            && s.connected
            && cur.requests.is_empty()
            && s.active_model_choice()
                .is_some_and(|m| crate::model::model_provider_key(&m.provider) == "antigravity");
        for q in queued {
            let mut status = row()
                .center_y()
                .gap(8.0)
                .child(text("Queued").font(k.ty.small).color(k.c.text_muted));
            if can_steer {
                let session = cur.session.clone();
                let id = q.id.clone();
                let timestamp = q.timestamp;
                let pending = s.sending_now.get(&session);
                status = status.child(
                    Button::new(if pending == Some(&id) { "Sending…" } else { "Send now" })
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .disabled(pending.is_some())
                        .on_press(move |s: &mut AppState| {
                            s.sending_now.insert(session.clone(), id.clone());
                            s.send_cmd(BackendCmd::SendNow {
                                session: session.clone(),
                                id: id.clone(),
                                timestamp,
                            });
                        })
                        .build(k),
                );
            }
            stream = stream.child(
                row()
                    .key(format!("pending-{}", q.id))
                    .w_full()
                    .justify_end()
                    .child(
                        col()
                            .shrink()
                            .max_w(560.0)
                            .gap(4.0)
                            .px(14.0)
                            .py(10.0)
                            .radius(18.0)
                            .fill(user_bubble(k).alpha(0.75))
                            .selection_group(true)
                            .child(render_pending_body(s, &cur.session, &q.id, &q.text, &refs, k))
                            .child(status),
                    ),
            );
        }
    }

    for item in pending_sending(cur.queued.as_deref(), &s.outbox, &cur.session) {
        stream = stream.child(
            row()
                .key(format!("pending-{}", item.id))
                .w_full()
                .justify_end()
                .child(
                    col()
                        .shrink()
                        .max_w(560.0)
                        .gap(4.0)
                        .px(14.0)
                        .py(10.0)
                        .radius(18.0)
                        .fill(user_bubble(k).alpha(0.75))
                        .selection_group(true)
                        .child(render_pending_body(s, &cur.session, &item.id, &item.text, &refs, k))
                        .child(text("Sending").font(k.ty.small).color(k.c.text_muted)),
                ),
        );
    }

    for req in &cur.requests {
        if !req.is_secret() {
            stream = stream.child(render_request(s, req, k));
        }
    }

    let centered = col().w_full().items_center().child(stream);
    let viewport = col()
        .key("chat-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::stick_bottom())
        .scroll_anchor()
        .on_at_bottom_if(|s: &mut AppState, at| {
            s.chat_at_bottom = at;
            false
        })
        .child(centered);

    scroll_bar(k, "chat-scroll-area", "chat-scroll", viewport)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
}

fn render_block(
    s: &AppState,
    session_id: &str,
    block: TranscriptBlock,
    find_q: Option<&str>,
    refs: &Rc<RefLookup>,
    phone: bool,
    k: &Kit,
) -> El {
    match block {
        TranscriptBlock::Day { key, label } => row()
            .key(key)
            .w_full()
            .center_y()
            .gap(12.0)
            .py(4.0)
            .child(el().grow(1.0).h(1.0).fill(k.c.border_base))
            .child(text(label).font(k.ty.small).color(k.c.text_faint))
            .child(el().grow(1.0).h(1.0).fill(k.c.border_base)),

        TranscriptBlock::User {
            key,
            row_id,
            text: body,
            at,
            images,
            steered,
        } => {
            let matched = find_q.is_some_and(|q| body.to_ascii_lowercase().contains(q));
            let mut bubble = col()
                .max_w(580.0)
                .gap(8.0)
                .px(14.0)
                .py(10.0)
                .radius(18.0)
                .fill(user_bubble(k))
                .selection_group(true)
                .border(
                    if matched { 1.5 } else { 0.0 },
                    if matched {
                        k.c.bg_accent
                    } else {
                        Color::TRANSPARENT
                    },
                );

            if images.len() > 1 || images.first().is_some_and(|p| crate::model::is_video_path(p)) {
                bubble = bubble.w_full();
            }
            if !body.is_empty() {
                bubble = bubble.child(render_user_text(&body, refs, k));
            }

            if !images.is_empty() {
                bubble = bubble.child(media_strip(s, session_id, row_id, &images, true, k));
            }

            let mut meta = row().center_y().gap(6.0).justify_end();
            if steered {
                meta = meta.child(text("steered").font(k.ty.small).color(k.c.text_faint));
            }
            if let Some(ts) = at {
                meta = meta.child(text(format_time(ts)).font(k.ty.small).color(k.c.text_faint));
            }
            if !body.is_empty() {
                meta = meta.child(
                    CopyButton::new(body.clone())
                        .label("Copy message")
                        .control_size(ControlSize::Mini)
                        .build(k),
                );
            }

            col()
                .key(key)
                .w_full()
                .items_end()
                .gap(4.0)
                .child(bubble)
                .child(meta)
        }

        TranscriptBlock::Assistant {
            key,
            row_id,
            text: body,
            files,
            secrets,
            at,
            reasoning,
            label,
            sender_title,
        } => {
            let matched = find_q.is_some_and(|q| body.to_ascii_lowercase().contains(q));
            let mut msg = col().key(key.clone()).w_full().gap(8.0);
            if matched {
                msg = msg
                    .pl(10.0)
                    .border_sides([0.0, 0.0, 0.0, 2.0], k.c.bg_accent);
            }

            if let Some(title) = sender_title.or(label) {
                msg = msg.child(
                    row()
                        .center_y()
                        .gap(6.0)
                        .child(Badge::new(title).variant(BadgeVariant::Subtle).build(k)),
                );
            }

            // Quiet borderless Reasoning disclosure
            if let Some(reason) = reasoning {
                let rkey = format!("reason-{key}");
                let open = s.expanded_reasoning.contains(&rkey);
                let toggle_key = rkey.clone();
                let muted = k.c.text_muted;
                let disclosure = Collapsible::new("Thought for a few seconds", open)
                    .ghost()
                    .control_size(ControlSize::Regular)
                    .arrow_always()
                    .leading(icon(&icons::BRAIN, 14.0).color(k.c.icon_muted))
                    .title_with(move |font, _| {
                        text("Thought for a few seconds").font(font).color(muted)
                    })
                    .on_toggle(move |s: &mut AppState| {
                        if !s.expanded_reasoning.remove(&toggle_key) {
                            s.expanded_reasoning.insert(toggle_key.clone());
                        }
                    })
                    .child(
                        col().w_full().pt(6.0).pb(4.0).pl(20.0).child(
                            portal_markdown(
                                &reason,
                                false,
                                Some(muted_markdown_style(k)),
                                true,
                                refs,
                                k,
                                CodeFrames::new(s, phone, (session_id, "reason", &key)),
                            )
                            .key(format!("reason-md-{key}")),
                        ),
                    )
                    .build(k)
                    .key(rkey);
                msg = msg.child(disclosure);
            }

            if !body.is_empty() {
                let md = portal_markdown(
                    &body, false, None, true, refs, k,
                    CodeFrames::new(s, phone, (session_id, "reply", &key)),
                )
                .key(format!("md-{key}"));
                msg = msg.child(md);
            }

            if !files.is_empty() {
                msg = msg.child(media_strip(s, session_id, row_id, &files, false, k));
            }

            for secret_name in secrets {
                msg = msg.child(secret_share_card(s, &secret_name, k));
            }

            // Quiet footer row with timestamp + native CopyButton
            let mut meta = row().center_y().gap(6.0);
            if let Some(ts) = at {
                meta = meta.child(text(format_time(ts)).font(k.ty.small).color(k.c.text_faint));
            }
            if !body.is_empty() {
                meta = meta.child(
                    CopyButton::new(body.clone())
                        .label("Copy reply")
                        .control_size(ControlSize::Mini)
                        .build(k),
                );
            }
            msg = msg.child(meta);

            msg
        }

        TranscriptBlock::Tools { key, steps } => render_tools_group(s, key, &steps, k),

        TranscriptBlock::System {
            key,
            first_line,
            rest,
            at,
        } => {
            let open = s.expanded_system.contains(&key);
            let tkey = key.clone();
            let mut box_el = col().key(key).w_full().gap(4.0);
            let mut line = row()
                .role("button")
                .label("Toggle system notice")
                .focusable(true)
                .center_y()
                .gap(6.0)
                .on_press(move |s: &mut AppState| {
                    if !s.expanded_system.remove(&tkey) {
                        s.expanded_system.insert(tkey.clone());
                    }
                })
                .child(
                    text(first_line)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .truncate(),
                );
            if let Some(ts) = at {
                line = line.child(
                    text(format!("· {}", format_time(ts)))
                        .font(k.ty.small)
                        .color(k.c.text_faint),
                );
            }
            box_el = box_el.child(line);
            if open && !rest.is_empty() {
                box_el = box_el.child(
                    text(rest)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .wrap()
                        .selectable(true)
                        .selection_color(k.selection()),
                );
            }
            box_el
        }

        TranscriptBlock::Handoff { key, note } => {
            let open = s.expanded_handoff.contains(&key);
            let hkey = key.clone();
            let md_key = format!("handoff-md-{key}");
            let muted = k.c.text_muted;
            col()
                .key(key)
                .w_full()
                .gap(6.0)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(12.0)
                        .child(el().grow(1.0).h(1.0).fill(k.c.border_base))
                        .child(text("new thread").font(k.ty.small).color(k.c.text_faint))
                        .child(el().grow(1.0).h(1.0).fill(k.c.border_base)),
                )
                .child(
                    Collapsible::new("handoff note", open)
                        .ghost()
                        .control_size(ControlSize::Small)
                        .arrow_always()
                        .title_with(move |font, _| text("handoff note").font(font).color(muted))
                        .on_toggle(move |s: &mut AppState| {
                            if !s.expanded_handoff.remove(&hkey) {
                                s.expanded_handoff.insert(hkey.clone());
                            }
                        })
                        .child(
                            col()
                                .w_full()
                                .pt(4.0)
                                .pl(12.0)
                                .border_sides([0.0, 0.0, 0.0, 2.0], k.c.border_base)
                                .child(
                                    portal_markdown(
                                        &note,
                                        false,
                                        Some(muted_markdown_style(k)),
                                        true,
                                        refs,
                                        k,
                                        CodeFrames::new(s, phone, (session_id, &md_key)),
                                    )
                                    .key(md_key),
                                ),
                        )
                        .build(k),
                )
        }

        TranscriptBlock::Note { key, text: body } => col()
            .key(key)
            .w_full()
            .gap(2.0)
            .child(
                text(body)
                    .font(k.ty.mono)
                    .color(k.c.text_muted)
                    .wrap()
                    .selectable(true)
                    .selection_color(k.selection()),
            ),
    }
}

#[derive(Clone, Copy)]
struct PillMdTheme {
    body: TextStyle,
    text: Color,
    muted: Color,
    accent: Color,
    code_bg: Color,
    pill_bg: Color,
    quote_rule: Color,
    rule: Color,
    selection: Color,
    para_gap: f32,
    list_indent: f32,
    list_gap: f32,
    wrap_anywhere: bool,
    dark: bool,
}

impl PillMdTheme {
    fn from_kit(k: &Kit, muted_mode: bool, wrap_anywhere: bool) -> Self {
        let body = if muted_mode {
            TextStyle {
                line_height: k.text_size(20.0),
                ..k.ty.text_small
            }
        } else {
            TextStyle {
                line_height: k.text_size(22.4),
                ..k.ty.body
            }
        };
        let text = if muted_mode {
            k.c.text_muted
        } else {
            k.c.text_base
        };
        let pill_bg = k.c.text_base.alpha(if k.dark { 0.10 } else { 0.075 });
        Self {
            body,
            text,
            muted: k.c.text_muted,
            accent: k.c.text_accent,
            code_bg: k.c.text_base.alpha(0.08),
            pill_bg,
            quote_rule: k.c.layer_03,
            rule: k.c.border_base,
            selection: k.c.bg_accent.alpha(0.26),
            para_gap: if muted_mode { 8.0 } else { 12.0 },
            list_indent: if muted_mode { 20.0 } else { 24.0 },
            list_gap: if muted_mode { 3.0 } else { 4.0 },
            wrap_anywhere,
            dark: k.dark,
        }
    }
}

pub(super) fn portal_markdown(
    source: &str,
    streaming: bool,
    style: Option<MarkdownStyle>,
    wrap_anywhere: bool,
    refs: &Rc<RefLookup>,
    k: &Kit,
    frames: CodeFrames,
) -> El {
    let normalized = links::normalize_portal_chat_links(source, &refs.origin);
    let src = normalized.as_ref();
    let has_tags = src.contains("@session:") || src.contains("@group:");
    if !has_tags {
        return build_markdown_chunk(src, streaming, style, wrap_anywhere, refs, k, frames);
    }

    let muted_mode = style.is_some();
    let ptheme = PillMdTheme::from_kit(k, muted_mode, wrap_anywhere);
    let chunks = split_markdown_chunks(src);
    let mut stack = col().w_full().gap(ptheme.para_gap);

    for (idx, chunk) in chunks.into_iter().enumerate() {
        let is_tag_chunk = (chunk.contains("@session:") || chunk.contains("@group:"))
            && !chunk_has_fence_or_table(chunk);
        if is_tag_chunk {
            let blocks = rune_kit::markdown::parse(chunk);
            let all_inline_friendly = !blocks.is_empty()
                && blocks.iter().all(|b| {
                    matches!(
                        b,
                        MdBlock::Para(_)
                            | MdBlock::Heading(_, _)
                            | MdBlock::List { .. }
                            | MdBlock::Quote(_)
                            | MdBlock::Rule
                    )
                });
            if all_inline_friendly {
                stack = stack.child(render_pill_blocks(&blocks, ptheme, refs, k).key(format!("pm-p-{idx}")));
                continue;
            }
        }
        let st = if muted_mode {
            Some(muted_markdown_style(k))
        } else {
            None
        };
        stack = stack.child(
            build_markdown_chunk(chunk, streaming, st, wrap_anywhere, refs, k, frames.chunk(idx))
                .key(format!("pm-m-{idx}")),
        );
    }
    stack
}

fn build_markdown_chunk(
    src: &str,
    streaming: bool,
    style: Option<MarkdownStyle>,
    wrap_anywhere: bool,
    refs: &Rc<RefLookup>,
    k: &Kit,
    frames: CodeFrames,
) -> El {
    let refs_file = Rc::clone(refs);
    let refs_open = Rc::clone(refs);
    let refs_find = Rc::clone(refs);
    let refs_style = Rc::clone(refs);
    let refs_help = Rc::clone(refs);
    let accent = k.c.bg_accent;
    let text_base = k.c.text_base;
    let dark = k.dark;

    let mut md = Markdown::new(src)
        .streaming(streaming)
        .selectable(true)
        .code_link(k.role_color(TextRole::Link), move |name| {
            refs_file.file_url(name).map(str::to_owned)
        })
        .text_links(refs.rev, move |run| links::find_tag_links(run, &refs_find))
        .link_style(move |url| portal_link_style(url, &refs_style, accent, text_base, dark))
        .link_help(move |url| portal_link_help(url, &refs_help))
        .on_link_tx(move |s: &mut AppState, url, tx| {
            s.open_link(refs_open.file_url(url).unwrap_or(url), tx)
        });
    if wrap_anywhere {
        md = md.wrap_anywhere(true);
    }
    let style = style.unwrap_or_else(|| MarkdownStyle::from_kit(k));
    if src.contains("```") || src.contains("~~~") {
        frames.apply(md, style, k)
    } else {
        md.render(&style)
    }
}

const CODE_RADIUS: f32 = 12.0;
const CODE_INSET: f32 = 5.0;
const CODE_INNER_RADIUS: f32 = CODE_RADIUS - CODE_INSET;

#[derive(Clone, Copy, Hash)]
pub(super) struct CodeFrames {
    scope: u64,
    copied: Option<u64>,
    phone: bool,
}

impl CodeFrames {
    pub(super) fn new(s: &AppState, phone: bool, scope: impl std::hash::Hash) -> Self {
        Self {
            scope: rune::memo::digest(&scope).0,
            copied: s.copied_code.as_ref().map(|(id, _)| *id),
            phone,
        }
    }

    fn chunk(self, index: usize) -> Self {
        Self { scope: rune::memo::digest(&(self.scope, index)).0, ..self }
    }

    fn apply(self, md: Markdown, style: MarkdownStyle, k: &Kit) -> El {
        let style = style.code_block_radius(CODE_INNER_RADIUS)
            .code_block(k.c.layer_01, k.c.layer_01);
        let kit = Rc::new(k.clone());
        let diff_kit = Rc::clone(&kit);
        md.code_frame_key((self, k.dark, k.ty.small_medium.size.to_bits()))
            .code_frame(move |card, code| {
                let label = code_language(code.language);
                self.frame(card, code.source, label, code.index, &kit)
            })
            .diff_frame(move |card, diff| {
                self.frame(card, diff.source, "Diff", diff.index, &diff_kit)
            })
            .render(&style)
    }

    fn frame(self, card: El, source: &str, label: &str, index: usize, k: &Kit) -> El {
        let id = rune::memo::digest(&(self.scope, label, index)).0;
        let source = source.to_owned();
        let size = if self.phone { 36.0 } else { 30.0 };
        let copy = CopyButton::on_press_tx(move |_: &mut AppState, tx| {
            tx.copy_then(source.clone(), move |s: &mut AppState, result, tx| {
                if result.is_ok() {
                    let mut feedback = rune_kit::CopyButtonState::new();
                    feedback.trigger_tx(CopyButton::DEFAULT_DURATION, tx);
                    s.copied_code = Some((id, feedback));
                    tx.announce("Copied", rune::LiveRegion::Polite);
                } else {
                    tx.announce("Copy failed", rune::LiveRegion::Polite);
                }
            });
        })
        .label("Copy code")
        .copied(self.copied == Some(id))
        .build(k)
        .size(size, size)
        .radius(CODE_INNER_RADIUS)
        .hover(Color::TRANSPARENT)
        .focus_ring_radius(CODE_INNER_RADIUS)
        .hover_fill(k.c.layer_01);
        let header = row().w_full().center_y().pl(12.0).gap(4.0)
            .child(text(label).font(k.ty.small_medium).color(k.c.text_muted).grow(1.0).truncate())
            .child(copy);
        col().w_full().radius(CODE_RADIUS).fill(k.c.layer_02)
            .border(1.0, k.c.border_base)
            .padding(CODE_INSET)
            .gap(4.0)
            .child(header)
            .child(card)
    }
}

fn code_language(language: Option<&str>) -> &str {
    let lang = language.unwrap_or_default();
    match lang.to_ascii_lowercase().as_str() {
        "" | "text" | "txt" | "plain" | "plaintext" => "Plain text",
        "yaml" | "yml" => "YAML",
        "sql" => "SQL",
        "json" => "JSON",
        "html" => "HTML",
        "css" => "CSS",
        "js" | "javascript" => "JavaScript",
        "ts" | "typescript" => "TypeScript",
        "py" | "python" => "Python",
        "md" | "markdown" => "Markdown",
        "rs" | "rust" => "Rust",
        "bash" => "Bash",
        _ => lang,
    }
}

/// Splits markdown into top-level blank-line-separated chunks while keeping fenced code blocks intact.
fn split_markdown_chunks(src: &str) -> Vec<&str> {
    let mut raw_blocks: Vec<&str> = Vec::new();
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut start = 0usize;
    let mut i = 0usize;
    let mut fence: Option<(u8, usize)> = None;

    while i < len {
        let line_start = i;
        while i < len && bytes[i] != b'\n' {
            i += 1;
        }
        let line_end = i;
        if i < len && bytes[i] == b'\n' {
            i += 1;
        }
        let line = &src[line_start..line_end];
        let trimmed = line.trim();

        if let Some((fch, flen)) = fence {
            let count = trimmed.bytes().take_while(|&b| b == fch).count();
            if count >= flen && trimmed[count..].trim().is_empty() {
                fence = None;
            }
            continue;
        }

        if let Some(&first) = trimmed.as_bytes().first()
            && (first == b'`' || first == b'~')
        {
            let count = trimmed.bytes().take_while(|&b| b == first).count();
            if count >= 3 {
                fence = Some((first, count));
                continue;
            }
        }

        if trimmed.is_empty() {
            let seg = src[start..line_start].trim();
            if !seg.is_empty() {
                raw_blocks.push(seg);
            }
            start = i;
        }
    }
    let tail = src[start..].trim();
    if !tail.is_empty() {
        raw_blocks.push(tail);
    }

    // Merge consecutive non-tag chunks back into single slices so rune_kit::Markdown owns them whole.
    let mut out: Vec<&str> = Vec::new();
    let mut run_start: Option<usize> = None;
    let mut run_end = 0usize;
    let base = src.as_ptr() as usize;

    for blk in raw_blocks {
        let blk_start = blk.as_ptr() as usize - base;
        let blk_end = blk_start + blk.len();
        let is_tag = (blk.contains("@session:") || blk.contains("@group:"))
            && !chunk_has_fence_or_table(blk);
        if is_tag {
            if let Some(rs) = run_start.take() {
                out.push(&src[rs..run_end]);
            }
            out.push(blk);
        } else {
            if run_start.is_none() {
                run_start = Some(blk_start);
            }
            run_end = blk_end;
        }
    }
    if let Some(rs) = run_start {
        out.push(&src[rs..run_end]);
    }
    out
}

fn chunk_has_fence_or_table(chunk: &str) -> bool {
    let mut saw_pipe = false;
    for line in chunk.lines() {
        let t = line.trim();
        if t.starts_with("```") || t.starts_with("~~~") {
            return true;
        }
        if t.contains('|') {
            if saw_pipe && t.bytes().all(|b| matches!(b, b'|' | b'-' | b':' | b' ' | b'\t')) {
                return true;
            }
            saw_pipe = true;
        }
    }
    false
}

fn render_pill_blocks(blocks: &[MdBlock], pt: PillMdTheme, refs: &RefLookup, k: &Kit) -> El {
    let mut stack = col().w_full().gap(pt.para_gap);
    for blk in blocks {
        match blk {
            MdBlock::Para(inl) => {
                stack = stack.child(render_pill_inline(inl, pt.body, pt.text, pt, refs, k));
            }
            MdBlock::Heading(level, inl) => {
                let (size, lh) = match level {
                    1 => (17.0, 24.0),
                    2 => (15.0, 24.0),
                    _ => (13.0, 20.0),
                };
                let font = TextStyle {
                    size: k.text_size(size),
                    weight: 600.0,
                    line_height: k.text_size(lh),
                    ..pt.body
                };
                let col_ink = if *level >= 4 { pt.muted } else { pt.text };
                stack = stack.child(render_pill_inline(inl, font, col_ink, pt, refs, k));
            }
            MdBlock::List { start, items } => {
                let mut list = col().w_full().gap(pt.list_gap);
                for (i, item_blocks) in items.iter().enumerate() {
                    let marker = match start {
                        Some(n) => format!("{}.", n + i as u64),
                        None => "\u{2022}".to_owned(),
                    };
                    list = list.child(
                        row()
                            .w_full()
                            .gap(8.0)
                            .pl((pt.list_indent - 16.0).max(4.0))
                            .child(text(marker).font(pt.body).color(pt.muted))
                            .child(
                                col()
                                    .grow(1.0)
                                    .min_w(0.0)
                                    .child(render_pill_blocks(item_blocks, pt, refs, k)),
                            ),
                    );
                }
                stack = stack.child(list);
            }
            MdBlock::Quote(inner) => {
                stack = stack.child(
                    col()
                        .w_full()
                        .pl(12.0)
                        .border_sides([0.0, 0.0, 0.0, 2.0], pt.quote_rule)
                        .child(render_pill_blocks(
                            inner,
                            PillMdTheme { text: pt.muted, ..pt },
                            refs,
                            k,
                        )),
                );
            }
            MdBlock::Rule => {
                stack = stack.child(el().w_full().h(1.0).fill(pt.rule));
            }
            _ => {}
        }
    }
    stack
}

fn group_swatch_hex(name: &str) -> u32 {
    match name {
        "blue" => 0x3b82f6,
        "green" => 0x22c55e,
        "yellow" => 0xeab308,
        "orange" => 0xf97316,
        "red" => 0xef4444,
        "teal" => 0x14b8a6,
        "purple" => 0xa855f7,
        _ => 0x71717a,
    }
}

/// Crisp, anti-aliased rounded square swatch for inline `@group:` capsule pills, cached per color.
pub(super) fn group_swatch_pixels(name: &str) -> Pixels {
    thread_local! {
        static CACHE: RefCell<HashMap<u32, Pixels>> = RefCell::new(HashMap::new());
    }
    let hex = group_swatch_hex(name);
    CACHE.with(|cache| {
        if let Some(px) = cache.borrow().get(&hex) {
            return px.clone();
        }
        // 52x52 px (4x supersampled for a 13pt icon slot): 8.4x8.4pt rounded square, 2.5pt radius,
        // shifted slightly right (+0.5pt) so the visual gap before the label matches the left pill pad.
        const SIZE: u32 = 52;
        const HALF: f32 = 16.8; // 8.4pt * 4 / 2
        const RAD: f32 = 10.0; // 2.5pt * 4
        const CX: f32 = 24.5;
        const CY: f32 = 26.0;
        let r = ((hex >> 16) & 0xff) as u8;
        let g = ((hex >> 8) & 0xff) as u8;
        let b = (hex & 0xff) as u8;
        let mut rgba = vec![0u8; (SIZE * SIZE * 4) as usize];
        for y in 0..SIZE {
            for x in 0..SIZE {
                let px = x as f32 + 0.5 - CX;
                let py = y as f32 + 0.5 - CY;
                let qx = px.abs() - (HALF - RAD);
                let qy = py.abs() - (HALF - RAD);
                let dist = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - RAD;
                let cov = (0.5 - dist).clamp(0.0, 1.0);
                if cov > 0.0 {
                    let i = ((y * SIZE + x) * 4) as usize;
                    rgba[i] = r;
                    rgba[i + 1] = g;
                    rgba[i + 2] = b;
                    rgba[i + 3] = (cov * 255.0).round() as u8;
                }
            }
        }
        let pixels = Pixels::from_rgba(SIZE, SIZE, rgba);
        cache.borrow_mut().insert(hex, pixels.clone());
        pixels
    })
}

enum PlacedPill {
    Icon(std::ops::Range<usize>, PillStyle),
    Image(std::ops::Range<usize>, PillStyle, Pixels),
}

pub(super) fn user_tag_bg(k: &Kit) -> Color {
    k.c.text_base.alpha(if k.dark { 0.11 } else { 0.08 })
}

pub(super) fn tag_style(bg: Color, fg: Color) -> PillStyle {
    PillStyle::new()
        .bg(bg)
        .fg(fg)
        .radius(999.0)
        .pad_x(7.5)
        .margin_x(1.0)
}

fn portal_pill(
    range: std::ops::Range<usize>,
    target: &PortalTarget,
    refs: &RefLookup,
    bg: Color,
    fg: Color,
) -> Option<PlacedPill> {
    let base = tag_style(bg, fg);
    match target {
        PortalTarget::Group(id) => {
            let color_name = refs.group_info(id).map(|(_, c)| c).unwrap_or("");
            Some(PlacedPill::Image(range, base, group_swatch_pixels(color_name)))
        }
        PortalTarget::Chat(_) => Some(PlacedPill::Icon(range, base.icon(&icons::CHAT_PILL))),
        _ => None,
    }
}

fn apply_placed_pills(mut e: El, pills: Vec<PlacedPill>) -> El {
    for p in pills {
        e = match p {
            PlacedPill::Icon(r, st) => e.pill(r, st),
            PlacedPill::Image(r, st, img) => e.pill_with_image(r, st, img),
        };
    }
    e
}

fn render_pill_inline(
    inl: &MdInline,
    font: TextStyle,
    color: Color,
    pt: PillMdTheme,
    refs: &RefLookup,
    _k: &Kit,
) -> El {
    let src = &inl.text;
    // Byte ranges already inside code spans or explicit markdown links are never scanned for `@session:`/`@group:`.
    let mut protected: Vec<(usize, usize)> = inl
        .spans
        .iter()
        .filter(|(_, _, st)| matches!(st, MdStyle::Code | MdStyle::CodePad | MdStyle::Link))
        .map(|&(a, b, _)| (a as usize, b as usize))
        .collect();
    protected.sort_unstable();

    let mut tag_matches: Vec<(usize, usize, String, String)> = Vec::new();
    let mut cursor = 0usize;
    for (pa, pb) in protected {
        if pa > cursor {
            for m in links::find_tag_matches(&src[cursor..pa], refs) {
                tag_matches.push((cursor + m.range.start, cursor + m.range.end, m.target, m.label));
            }
        }
        cursor = cursor.max(pb);
    }
    if cursor < src.len() {
        for m in links::find_tag_matches(&src[cursor..], refs) {
            tag_matches.push((cursor + m.range.start, cursor + m.range.end, m.target, m.label));
        }
    }

    // Rebuild display text and exact byte-offset mapping from original `inl.text` -> `display`.
    let mut display = String::with_capacity(src.len());
    let mut offset_map = vec![0usize; src.len() + 1];
    let mut placed_tags: Vec<(usize, usize, String)> = Vec::with_capacity(tag_matches.len());
    let mut last = 0usize;

    for (orig_start, orig_end, target, label) in tag_matches {
        for (delta, slot) in offset_map[last..=orig_start].iter_mut().enumerate() {
            *slot = display.len() + delta;
        }
        display.push_str(&src[last..orig_start]);
        let new_start = display.len();
        display.push_str(&label);
        let new_end = display.len();
        for slot in &mut offset_map[orig_start + 1..=orig_end] {
            *slot = new_end;
        }
        placed_tags.push((new_start, new_end, target));
        last = orig_end;
    }
    for (delta, slot) in offset_map[last..=src.len()].iter_mut().enumerate() {
        *slot = display.len() + delta;
    }
    display.push_str(&src[last..]);

    let mut spans: Vec<Span> = Vec::new();
    let mut strikes: Vec<(usize, usize)> = Vec::new();
    let mut uncopied: Vec<std::ops::Range<usize>> = Vec::new();
    let mut link_entries: Vec<Link> = Vec::new();
    let mut pills: Vec<PlacedPill> = Vec::new();

    // Explicit markdown links (e.g. `[open lease thread](https://portal.nako.bot/#/c/...)` or external URLs).
    for (orig_a, orig_b, url) in &inl.links {
        let a = offset_map[*orig_a];
        let b = offset_map[*orig_b];
        if a >= b {
            continue;
        }
        let url = refs.file_url(url).unwrap_or(url);
        let help = portal_link_help(url, refs).unwrap_or_default();
        if let Some((span, hover)) = portal_link_style(url, refs, pt.accent, pt.text, pt.dark) {
            spans.push(Span {
                start: a as u32,
                end: b as u32,
                ..span
            });
            link_entries.push(Link::new(a..b, url.to_owned()).hover(hover).help(help));
        } else {
            spans.push(
                Span::new(a, b)
                    .color(pt.accent)
                    .underline(pt.accent.alpha(0.4)),
            );
            link_entries.push(
                Link::new(a..b, url.to_owned())
                    .hover(LinkPaint::new().underline(pt.accent))
                    .help(help),
            );
        }
    }

    // Inline formatting spans from parsed markdown.
    for &(orig_a, orig_b, st) in &inl.spans {
        let (orig_a, orig_b) = (orig_a as usize, orig_b as usize);
        let a = offset_map[orig_a];
        let b = offset_map[orig_b];
        if a >= b {
            continue;
        }
        match st {
            MdStyle::Strong => spans.push(Span::new(a, b).weight(670.0)),
            MdStyle::Em => spans.push(Span::new(a, b).italic()),
            MdStyle::Strike => strikes.push((a, b)),
            MdStyle::CodePad => {
                uncopied.push(a..b);
                spans.push(Span::new(a, b).size((font.size * 0.65).max(1.0)));
            }
            MdStyle::Code => {
                let mut sp = Span::new(a, b).size(font.size * 0.9).bg(pt.code_bg, 3.5);
                sp.mono = true;
                if let Some(url) = refs.file_url(&src[orig_a..orig_b])
                    && !inl
                        .links
                        .iter()
                        .any(|(x, y, _)| *x <= orig_a && orig_b <= *y)
                {
                    sp = sp.color(pt.accent);
                    link_entries.push(Link::new(a..b, url));
                }
                spans.push(sp);
            }
            MdStyle::Link | MdStyle::Math => {}
        }
    }

    // Resolved `@session:` and `@group:` tags rendered as true Rune capsule pills.
    for (a, b, target) in placed_tags {
        if a >= b {
            continue;
        }
        let help = portal_link_help(&target, refs).unwrap_or_default();
        let parsed = links::parse_portal_target(&target, &refs.origin);
        if let Some(ref pt_target) = parsed
            && let Some(placed) = portal_pill(a..b, pt_target, refs, pt.pill_bg, pt.text)
        {
            spans.push(Span::new(a, b).weight(500.0));
            pills.push(placed);
            link_entries.push(
                Link::new(a..b, target)
                    .hover(LinkPaint::new().color(pt.text.alpha(0.72)))
                    .help(help),
            );
        } else {
            spans.push(Span::new(a, b).color(pt.accent).underline(pt.accent.alpha(0.4)));
            link_entries.push(Link::new(a..b, target).help(help));
        }
    }

    let mut e = rich(display, spans)
        .font(font)
        .color(color)
        .exact_lines()
        .wrap_greedy()
        .w_full();
    if pt.wrap_anywhere {
        e = e.wrap_anywhere();
    }
    e = apply_placed_pills(e, pills);
    for (a, b) in strikes {
        e = e.strike(a, b, None);
    }
    for link in link_entries {
        e = e.link(link);
    }
    e = e
        .link_menu(false)
        .on_link(|s: &mut AppState, url, tx| s.open_link(url, tx))
        .selectable(true)
        .selection_color(pt.selection);
    for r in uncopied {
        e = e.uncopied(r);
    }
    e
}

fn portal_link_style(
    url: &str,
    refs: &RefLookup,
    _accent: Color,
    text_base: Color,
    dark: bool,
) -> Option<(Span, LinkPaint)> {
    match links::parse_portal_target(url, &refs.origin)? {
        PortalTarget::Chat(_) | PortalTarget::Group(_) => {
            let rest_ul = text_base.alpha(if dark { 0.34 } else { 0.30 });
            let hover_ul = text_base.alpha(if dark { 0.80 } else { 0.75 });
            Some((
                Span::new(0, 0)
                    .color(text_base)
                    .weight(500.0)
                    .underline(rest_ul),
                LinkPaint::new().color(text_base).underline(hover_ul),
            ))
        }
        PortalTarget::NewChat | PortalTarget::Requests | PortalTarget::Desktops | PortalTarget::Docs { .. } | PortalTarget::Settings(_) => None,
    }
}

fn portal_link_help(url: &str, refs: &RefLookup) -> Option<String> {
    match links::parse_portal_target(url, &refs.origin)? {
        PortalTarget::Chat(id) => Some(match refs.chat_title(&id) {
            Some(title) => format!("Open chat · {title} ({id})"),
            None => format!("Open chat · {id}"),
        }),
        PortalTarget::Group(id) => Some(format!("Open group · {}", refs.group_label(&id))),
        PortalTarget::NewChat => Some("Open new chat".to_owned()),
        PortalTarget::Desktops => Some("Open desktops".to_owned()),
        PortalTarget::Requests => Some("Open requests".to_owned()),
        PortalTarget::Docs { .. } => Some("Open docs".to_owned()),
        PortalTarget::Settings(page) => Some(format!("Open Settings · {}", page.label())),
    }
}

fn push_user_plain(
    display: &mut String,
    run: &str,
    color: Color,
    spans: &mut Vec<Span>,
    link_entries: &mut Vec<Link>,
) {
    let base = display.len();
    display.push_str(run);
    for r in links::find_bare_urls(run) {
        let (start, end) = (base + r.start, base + r.end);
        spans.push(
            Span::new(start, end)
                .color(color)
                .underline(color.alpha(0.4)),
        );
        link_entries
            .push(Link::new(start..end, &run[r]).hover(LinkPaint::new().underline(color)));
    }
}

fn render_user_text(body: &str, refs: &RefLookup, k: &Kit) -> El {
    let normalized = links::normalize_portal_chat_links(body, &refs.origin);
    let src = normalized.as_ref();
    let matches = links::find_tag_matches(src, refs);
    let mut display = String::with_capacity(src.len());
    let mut spans = Vec::with_capacity(matches.len());
    let mut link_entries = Vec::with_capacity(matches.len());
    let mut pills: Vec<PlacedPill> = Vec::with_capacity(matches.len());
    let mut last = 0usize;
    let pill_bg = user_tag_bg(k);
    let link_color = k.role_color(TextRole::Link);

    for m in matches {
        push_user_plain(
            &mut display,
            &src[last..m.range.start],
            link_color,
            &mut spans,
            &mut link_entries,
        );
        let start = display.len();
        display.push_str(&m.label);
        let end = display.len();
        let help = portal_link_help(&m.target, refs).unwrap_or_default();
        if let Some(target) = links::parse_portal_target(&m.target, &refs.origin)
            && let Some(placed) = portal_pill(start..end, &target, refs, pill_bg, k.c.text_base)
        {
            spans.push(Span::new(start, end).weight(500.0));
            pills.push(placed);
            link_entries.push(
                Link::new(start..end, m.target.clone())
                    .hover(LinkPaint::new().color(k.c.text_base.alpha(0.72)))
                    .help(help),
            );
        } else {
            spans.push(Span::new(start, end).color(link_color).underline(link_color.alpha(0.4)));
            link_entries.push(Link::new(start..end, m.target.clone()).help(help));
        }
        last = m.range.end;
    }
    push_user_plain(
        &mut display,
        &src[last..],
        link_color,
        &mut spans,
        &mut link_entries,
    );

    if link_entries.is_empty() {
        return text(body)
            .font(k.ty.body)
            .color(k.c.text_base)
            .wrap_anywhere()
            .selectable(true)
            .selection_color(k.selection());
    }

    let body_font = TextStyle {
        line_height: k.text_size(22.4),
        ..k.ty.body
    };
    let mut el = rich(display, spans)
        .font(body_font)
        .color(k.c.text_base)
        .exact_lines()
        .wrap_anywhere()
        .link_menu(false)
        .on_link(|s: &mut AppState, url, tx| s.open_link(url, tx));
    el = apply_placed_pills(el, pills);
    for link in link_entries {
        el = el.link(link);
    }
    el.selectable(true).selection_color(k.selection())
}

fn muted_markdown_style(k: &Kit) -> MarkdownStyle {
    let body = TextStyle {
        line_height: k.text_size(20.0),
        ..k.ty.text_small
    };
    let heading = TextStyle {
        weight: 600.0,
        ..body
    };
    let code_block = TextStyle {
        size: k.text_size(12.0),
        line_height: k.text_size(18.0),
        ..k.ty.mono
    };
    MarkdownStyle::from_kit(k)
        .text(k.c.text_muted)
        .muted(k.c.text_faint)
        .heading_color(k.c.text_muted)
        .strong_color(k.c.text_muted)
        .inline_code_text(k.c.text_muted)
        .body_font(body)
        .heading_font(1, heading)
        .heading_font(2, heading)
        .heading_font(3, heading)
        .code_block_font(code_block)
        .paragraph_margin(0.0, 8.0)
        .heading_margin(1, 12.0, 4.0)
        .heading_margin(2, 10.0, 4.0)
        .heading_margin(3, 8.0, 4.0)
        .list(20.0, 3.0)
}

fn secret_share_card(s: &AppState, name: &str, k: &Kit) -> El {
    let revealed = s.revealed_secrets.get(name);
    let n_rev = name.to_owned();
    let n_copy = name.to_owned();

    let mut card = col()
        .key(format!("secret-card-{name}"))
        .w_full()
        .max_w(420.0)
        .gap(6.0)
        .px(12.0)
        .py(8.0)
        .radius(14.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_base)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(icon(&icons::KEY_ROUND, 14.0).color(k.c.icon_accent))
                .child(
                    text(name)
                        .font(k.ty.mono)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .truncate(),
                )
                .child(
                    IconButton::new(if revealed.is_some() {
                        &icons::EYE_OFF
                    } else {
                        &icons::EYE
                    })
                    .variant(IconButtonVariant::Ghost)
                    .label(if revealed.is_some() {
                        "Hide secret"
                    } else {
                        "Reveal secret"
                    })
                    .on_press(move |s: &mut AppState| {
                        if s.revealed_secrets.remove(&n_rev).is_none() {
                            if s.demo_mode {
                                s.revealed_secrets
                                    .insert(n_rev.clone(), "demo-secret-value-****".into());
                            } else {
                                s.send_cmd(BackendCmd::RevealSecret {
                                    name: n_rev.clone(),
                                    copy: false,
                                });
                            }
                        }
                    })
                    .build(k),
                )
                .child(
                    IconButton::new(&icons::COPY)
                        .variant(IconButtonVariant::Ghost)
                        .label(format!("Copy {name}"))
                        .on_press(move |s: &mut AppState| {
                            s.send_cmd(BackendCmd::RevealSecret {
                                name: n_copy.clone(),
                                copy: true,
                            });
                        })
                        .build(k),
                ),
        );

    if let Some(val) = revealed {
        card = card.child(
            el().w_full()
                .px(8.0)
                .py(6.0)
                .radius(8.0)
                .fill(k.c.layer_02)
                .child(
                    text(val)
                        .w_full()
                        .font(k.ty.mono)
                        .color(k.c.text_base)
                        .wrap_anywhere()
                        .selectable(true)
                        .selection_color(k.selection()),
                ),
        );
    }

    card
}

/// Quiet borderless tool call disclosure.
fn render_tools_group(s: &AppState, key: String, steps: &[ToolStep], k: &Kit) -> El {
    let open = s.expanded_tools.contains(&key);
    let tkey = key.clone();
    let count = steps.len();
    let label = if count == 1 {
        "1 tool call".to_owned()
    } else {
        format!("{count} tool calls")
    };
    let label_title = label.clone();
    let muted = k.c.text_muted;

    let mut collapsible = Collapsible::new(label, open)
        .ghost()
        .control_size(ControlSize::Regular)
        .arrow_always()
        .leading(icon(&icons::HAMMER, 14.0).color(k.c.icon_muted))
        .title_with(move |font, _| text(label_title).font(font).color(muted))
        .on_toggle(move |s: &mut AppState| {
            if !s.expanded_tools.remove(&tkey) {
                s.expanded_tools.insert(tkey.clone());
            }
        });

    if open {
        let mut inner = col().w_full().gap(6.0).pt(4.0).pl(20.0);
        for step in steps {
            let leading = match step.state.as_str() {
                "running" => Spinner::new().size(13.0).color(k.c.icon_accent).build(k),
                "failed" => icon(&icons::CLOSE, 13.0).color(k.c.danger.icon),
                _ => icon(&icons::CHECK, 13.0).color(k.c.icon_muted),
            };
            inner = inner.child(
                row()
                    .key(step.key.clone())
                    .center_y()
                    .gap(8.0)
                    .child(leading)
                    .child(
                        text(&step.name)
                            .font(k.ty.small_medium)
                            .color(if step.state == "running" {
                                k.c.text_base
                            } else {
                                k.c.text_muted
                            }),
                    )
                    .child(
                        text(&step.context)
                            .font(k.ty.small)
                            .color(k.c.text_faint)
                            .grow(1.0)
                            .truncate(),
                    ),
            );
        }
        collapsible = collapsible.child(inner);
    }

    collapsible.build(k).key(key)
}

pub(super) fn working_shimmer(status: &str, surface_bg: Color, reduced_motion: bool, k: &Kit) -> El {
    let mut wrapper = row()
        .key("working-shimmer")
        .self_start()
        .w_fit()
        .clip_soft(0.0)
        .child(text(status).font(k.ty.body).color(k.c.text_muted));

    if !reduced_motion {
        // Shimmer: 250%-wide strip sweeping left-to-right over 2s
        // (CSS background-position 100% -> 0%, i.e. -0.6..=0.0 of strip width), with a
        // linear background-colored band centered at 50% ± ~10.5% over muted text.
        let clear = surface_bg.alpha(0.0);
        let sweep = el()
            .key("working-shimmer-sweep")
            .absolute(0.0, 0.0)
            .w_frac(2.5)
            .h_full()
            .linear_gradient(
                std::f32::consts::FRAC_PI_2,
                [
                    (0.0, clear),
                    (0.39, clear),
                    (0.5, surface_bg),
                    (0.61, clear),
                    (1.0, clear),
                ],
            )
            .looping(LoopSpec::slide(2.0, [-0.6, 0.0], [0.0, 0.0]).easing(Easing::LINEAR))
            .a11y_hidden();
        wrapper = wrapper.child(sweep);
    }

    wrapper
}

fn render_live_turn(
    s: &AppState,
    session_id: &str,
    tail: &LiveTail,
    surface_bg: Color,
    reduced_motion: bool,
    refs: &Rc<RefLookup>,
    phone: bool,
    k: &Kit,
) -> El {
    let mut live_col = col().key("live-turn").w_full().gap(10.0);

    for item in &tail.items {
        match item {
            LiveTailItem::Tools { start_idx, steps } => {
                let key = format!("live-tools-{session_id}-{start_idx}");
                live_col = live_col.child(render_tools_group(s, key, steps, k));
            }
            LiveTailItem::Message {
                id,
                text,
                streaming,
            } => {
                live_col = live_col.child(
                    portal_markdown(
                        text, *streaming, None, true, refs, k,
                        CodeFrames::new(s, phone, (session_id, "live", id)),
                    )
                    .key(format!("live-md-{id}")),
                );
            }
        }
    }

    if tail.show_working {
        let status = if tail.handoff_running {
            "starting a new thread\u{2026}"
        } else {
            "working\u{2026}"
        };
        live_col = live_col.child(working_shimmer(status, surface_bg, reduced_motion, k));
    }

    live_col
}

/// Text and local image previews of a message that isn't in the saved transcript yet.
fn render_pending_body(
    s: &AppState,
    session_id: &str,
    id: &str,
    body: &str,
    refs: &RefLookup,
    k: &Kit,
) -> El {
    let Some(images) = s.sent_images.get(id) else {
        return render_user_text(body, refs, k);
    };
    let (body, _) = split_user_media(body);
    let mut out = col().gap(8.0);
    if !body.is_empty() {
        out = out.child(render_user_text(&body, refs, k));
    }
    out.child(media_strip(s, session_id, None, images, true, k))
}

fn render_request(s: &AppState, req: &PortalRequest, k: &Kit) -> El {
    match req {
        PortalRequest::Approval { id, params, .. } => {
            let mut card = col()
                .key(format!("req-{}", id))
                .w_full()
                .gap(10.0)
                .padding(14.0)
                .radius(14.0)
                .fill(k.c.layer_01)
                .border(1.0, k.c.warning.border)
                .child(
                    text("Needs your ok.")
                        .font(k.ty.ui_medium)
                        .color(k.c.warning.fg),
                );
            if let Some(ref description) = params.description {
                card = card.child(
                    text(description)
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .w_full()
                        .wrap_anywhere()
                        .selectable(true)
                        .selection_color(k.selection()),
                );
            }
            if let Some(ref cmd) = params.command {
                card = card.child(
                    el().w_full()
                        .padding(10.0)
                        .radius(8.0)
                        .fill(k.c.layer_02)
                        .child(
                            text(cmd)
                                .font(k.ty.mono)
                                .color(k.c.text_base)
                                .w_full()
                                .wrap_anywhere()
                                .selectable(true)
                                .selection_color(k.selection()),
                        ),
                );
            }
            let mut actions = row().flex_wrap().gap(8.0);
            for choice in &params.choices {
                let label = APPROVAL_LABELS
                    .iter()
                    .find(|(k, _)| k == &choice.as_str())
                    .map(|(_, v)| *v)
                    .unwrap_or(choice.as_str());
                let rid = id.clone();
                let ch = choice.clone();
                let variant = if choice == "deny" {
                    ButtonVariant::Neutral
                } else {
                    ButtonVariant::Submit
                };
                actions = actions.child(
                    Button::new(label)
                        .variant(variant)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.answer_approval(rid.clone(), ch.clone())
                        })
                        .build(k),
                );
            }
            card.child(actions)
        }
        PortalRequest::Clarify { id, params, .. } => {
            let mut card = col()
                .key(format!("req-{}", id))
                .w_full()
                .gap(12.0)
                .padding(14.0)
                .radius(14.0)
                .fill(k.c.layer_01)
                .border(1.0, k.c.border_strong);
            let questions = &params.questions;
            for q in questions {
                let current_val = s
                    .clarify_answers
                    .get(id)
                    .and_then(|m| m.get(&q.qid))
                    .map(|e| e.text.clone())
                    .unwrap_or_default();
                let mut qcol = col()
                    .w_full()
                    .gap(8.0)
                    .child(text(&q.question).font(k.ty.ui_medium).color(k.c.text_base).wrap());
                if let Some(ref choices) = q.choices {
                    let mut chips = row().flex_wrap().gap(6.0);
                    for choice in choices {
                        let rid = id.clone();
                        let qid = q.qid.clone();
                        let val = choice.clone();
                        let active = current_val == *choice;
                        chips = chips.child(
                            Button::new(choice)
                                .variant(if active {
                                    ButtonVariant::Submit
                                } else {
                                    ButtonVariant::Neutral
                                })
                                .control_size(ControlSize::Small)
                                .on_press(move |s: &mut AppState| {
                                    s.set_clarify_choice(&rid, &qid, val.clone());
                                })
                                .build(k),
                        );
                    }
                    qcol = qcol.child(chips);
                }
                let edit = s
                    .clarify_answers
                    .get(id)
                    .and_then(|m| m.get(&q.qid))
                    .cloned()
                    .unwrap_or_default();
                let rid_e = id.clone();
                let qid_e = q.qid.clone();
                let rid_s = id.clone();
                qcol = qcol.child(
                    TextInput::new(format!("clarify-{id}-{}", q.qid), &edit)
                        .width(None)
                        .placeholder("Type your answer...")
                        .label(&q.question)
                        .on_edit(move |s: &mut AppState| {
                            s.clarify_answers
                                .entry(rid_e.clone())
                                .or_default()
                                .entry(qid_e.clone())
                                .or_default()
                        })
                        .on_submit(move |s: &mut AppState, _| {
                            s.submit_clarify(rid_s.clone());
                        })
                        .build(k),
                );
                card = card.child(qcol);
            }
            let rid_submit = id.clone();
            card = card.child(
                row().w_full().justify_end().child(
                    Button::new("Send answers")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.submit_clarify(rid_submit.clone()))
                        .build(k),
                ),
            );
            card
        }
        PortalRequest::Secret { .. } => el(),
    }
}
