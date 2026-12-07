use crate::backend::{BackendCmd, file_api_url};
use crate::icons;
use crate::model::{
    PortalRequest, ToolStep, TranscriptBlock, build_transcript_blocks, format_time, is_image_path,
};
use crate::state::{ActiveRoute, AppState};
use crate::theme::NakoColors;
use crate::ui::{avatar_el, needs_custom_window_controls, window_controls};
use rune::{Cx, El, ScrollSpec, SurfaceFit, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit,
    Markdown, Placement, Popover, Spinner, TextInput, scroll_bar,
};

const APPROVAL_LABELS: &[(&str, &str)] = &[
    ("once", "Allow once"),
    ("session", "Allow this session"),
    ("always", "Always allow"),
    ("deny", "Deny"),
];

pub fn header(
    s: &AppState,
    k: &Kit,
    c: &NakoColors,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let insets = cx.chrome_insets();
    let title = match &s.route {
        ActiveRoute::NewChat => "New chat".to_owned(),
        ActiveRoute::Chat(id) => s
            .current
            .as_ref()
            .filter(|cur| &cur.session == id)
            .map(|cur| cur.title.clone())
            .or_else(|| {
                s.sessions
                    .iter()
                    .find(|r| &r.id == id)
                    .map(|r| r.title.clone())
            })
            .unwrap_or_else(|| "Chat".to_owned()),
        ActiveRoute::Settings(page) => format!("Settings · {}", page.label()),
        ActiveRoute::Docs => "Docs".to_owned(),
    };

    let open_in_browser_url = match &s.route {
        ActiveRoute::Chat(id) => format!("{}/#/c/{id}", s.origin_str()),
        ActiveRoute::NewChat => format!("{}/#/new", s.origin_str()),
        ActiveRoute::Settings(_) => format!("{}/#/settings", s.origin_str()),
        ActiveRoute::Docs => format!("{}/#/docs", s.origin_str()),
    };

    let mut bar = row()
        .key("chat-header")
        .w_full()
        .h(insets.height.max(46.0))
        .px(12.0)
        .center_y()
        .gap(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], c.border)
        .window_drag();

    if !s.sidebar_open && insets.leading > 0.0 {
        bar = bar.child(el().w(insets.leading));
    }

    if !s.sidebar_open {
        bar = bar.child(
            IconButton::new(&icons::SIDEBAR_LEFT)
                .variant(IconButtonVariant::Ghost)
                .label("Show chats")
                .on_press(|s: &mut AppState| s.toggle_sidebar())
                .build(k),
        );
    }

    bar = bar.child(
        text(title)
            .font(k.ty.body_medium)
            .color(c.fg)
            .grow(1.0)
            .truncate(),
    );

    if let ActiveRoute::Chat(ref id) = s.route {
        // Background processes popover when active or present
        if !s.processes.is_empty() {
            bar = bar.child(processes_popover(s, id, k, c, layer));
        }

        // In-chat Find toggle
        bar = bar.child(
            IconButton::new(&icons::SEARCH)
                .variant(IconButtonVariant::Ghost)
                .pressed(s.chat_find_open)
                .label("Find in chat")
                .on_press(|s: &mut AppState| {
                    s.chat_find_open = !s.chat_find_open;
                    s.chat_find_idx = 0;
                })
                .build(k),
        );

        let rid = id.clone();
        bar = bar.child(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::Ghost)
                .label("Refresh chat")
                .on_press(move |s: &mut AppState| {
                    s.send_cmd(BackendCmd::LoadSession {
                        id: rid.clone(),
                        refresh: true,
                    });
                    s.send_cmd(BackendCmd::LoadProcesses {
                        session: rid.clone(),
                    });
                })
                .build(k),
        );
    }

    bar = bar.child(
        IconButton::new(&icons::EXTERNAL)
            .variant(IconButtonVariant::Ghost)
            .label("Open in browser")
            .on_press_tx(move |_: &mut AppState, tx| {
                let _ = tx.open_url(&open_in_browser_url);
            })
            .build(k),
    );

    if let Some(controls) = window_controls(c, needs_custom_window_controls()) {
        bar = bar.child(controls);
    }

    bar
}

fn processes_popover(
    s: &AppState,
    session_id: &str,
    k: &Kit,
    c: &NakoColors,
    layer: &mut Vec<El>,
) -> El {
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
        .fill(c.secondary)
        .border(1.0, c.border)
        .hover_fill(c.hover)
        .on_press(|s: &mut AppState| {
            let next = !s.processes_open;
            s.close_popovers();
            s.processes_open = next;
        })
        .child(icon(&icons::TERMINAL, 12.0).color(if running_count > 0 {
            c.status_working
        } else {
            c.muted_fg
        }))
        .child(text(label).font(k.ty.small).color(c.fg));

    let mut list = col().w_full().max_h(260.0).gap(6.0).scroll(ScrollSpec::default());
    for proc in &s.processes {
        let sid = session_id.to_owned();
        let pid = proc.id.clone();
        let dot_color = if proc.running {
            c.status_working
        } else if proc.exit_code.unwrap_or(0) == 0 {
            c.status_online
        } else {
            c.destructive
        };
        list = list.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .px(8.0)
                .py(6.0)
                .radius(6.0)
                .fill(c.secondary)
                .child(el().size(7.0, 7.0).radius(3.5).fill(dot_color))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(&proc.command).font(k.ty.mono).color(c.fg).truncate())
                        .child(
                            text(if proc.running {
                                "running".to_owned()
                            } else {
                                format!("exit {}", proc.exit_code.unwrap_or(0))
                            })
                            .font(k.ty.small)
                            .color(c.muted_fg),
                        ),
                )
                .child(
                    Button::new("Log")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.processes_open = false;
                            s.send_cmd(BackendCmd::LoadProcessLog {
                                session: sid.clone(),
                                process_id: pid.clone(),
                            });
                        })
                        .build(k),
                ),
        );
    }

    Popover::new("processes-popover")
        .trigger(trigger)
        .open(s.processes_open)
        .placement(Placement::BottomEnd)
        .width(340.0)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.processes_open = false)
        .child(list)
        .build(k, layer)
}

pub fn body(s: &AppState, k: &Kit, c: &NakoColors, _layer: &mut Vec<El>) -> El {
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
                .fill(c.destructive.alpha(0.14))
                .border_sides([0.0, 0.0, 1.0, 0.0], c.destructive.alpha(0.3))
                .child(
                    text(err)
                        .font(k.ty.text_small)
                        .color(c.destructive)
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
        outer = outer.child(chat_find_bar(s, k, c));
    }

    match &s.route {
        ActiveRoute::NewChat => outer.child(empty_new_chat(s, k, c)),
        ActiveRoute::Chat(_) => {
            if s.loading_session && s.current.is_none() {
                outer.child(
                    col()
                        .grow(1.0)
                        .w_full()
                        .center()
                        .gap(10.0)
                        .child(Spinner::new().build(k))
                        .child(
                            text("Loading chat...")
                                .font(k.ty.text_small)
                                .color(c.muted_fg),
                        ),
                )
            } else if let Some(ref cur) = s.current {
                outer.child(transcript_view(s, cur, k, c))
            } else {
                outer.child(empty_new_chat(s, k, c))
            }
        }
        ActiveRoute::Settings(_) | ActiveRoute::Docs => outer,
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

fn chat_find_bar(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let total = count_chat_matches(s);
    let q_nonempty = !s.chat_find_input.text.trim().is_empty();
    let status = if !q_nonempty {
        String::new()
    } else if total == 0 {
        "0 matches".to_owned()
    } else {
        format!("{} / {}", (s.chat_find_idx % total) + 1, total)
    };

    row()
        .key("chat-find-bar")
        .w_full()
        .center_y()
        .gap(8.0)
        .px(16.0)
        .py(8.0)
        .fill(c.card)
        .border_sides([0.0, 0.0, 1.0, 0.0], c.border)
        .child(
            el().w(260.0).child(
                TextInput::new(&s.chat_find_input)
                    .width(None)
                    .placeholder("Find in chat...")
                    .label("Find in chat")
                    .on_edit(|s: &mut AppState| &mut s.chat_find_input)
                    .on_change(|s: &mut AppState, _| s.chat_find_idx = 0)
                    .on_submit(move |s: &mut AppState, _| {
                        let count = count_chat_matches(s);
                        if count > 0 {
                            s.chat_find_idx = (s.chat_find_idx + 1) % count;
                        }
                    })
                    .build(k)
                    .key("chat-find-input"),
            ),
        )
        .child(text(status).font(k.ty.small).color(c.muted_fg))
        .child(
            Button::new("Prev")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    let count = count_chat_matches(s);
                    if count > 0 {
                        s.chat_find_idx = if s.chat_find_idx == 0 {
                            count - 1
                        } else {
                            s.chat_find_idx - 1
                        };
                    }
                })
                .build(k),
        )
        .child(
            Button::new("Next")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    let count = count_chat_matches(s);
                    if count > 0 {
                        s.chat_find_idx = (s.chat_find_idx + 1) % count;
                    }
                })
                .build(k),
        )
        .child(el().grow(1.0))
        .child(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::Ghost)
                .label("Close find")
                .on_press(|s: &mut AppState| s.chat_find_open = false)
                .build(k),
        )
}

fn empty_new_chat(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let greeting =
        s.me.as_ref()
            .and_then(|m| m.name.as_deref())
            .filter(|n| !n.trim().is_empty())
            .map(|n| format!("Hey {n}, what are we working on?"))
            .unwrap_or_else(|| "What are we working on?".to_owned());

    col()
        .key("empty-chat")
        .grow(1.0)
        .w_full()
        .center()
        .gap(12.0)
        .padding(24.0)
        .child(avatar_el(s, 48.0))
        .child(text(greeting).font(k.ty.body_medium).color(c.fg))
        .child(
            text("Connected to your Nako Portal server over native Rune.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        )
}

fn transcript_view(s: &AppState, cur: &crate::model::OpenSession, k: &Kit, c: &NakoColors) -> El {
    let notes = s
        .command_notes
        .get(&cur.session)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let blocks = build_transcript_blocks(&cur.messages, notes);
    let find_q = if s.chat_find_open {
        let q = s.chat_find_input.text.trim().to_ascii_lowercase();
        (!q.is_empty()).then_some(q)
    } else {
        None
    };

    let mut stream = col().w_full().max_w(780.0).gap(16.0).px(20.0).py(20.0);

    // Load older turns button when earlier pages exist.
    if cur.start > 0 {
        let sid = cur.session.clone();
        let before = cur.cursor.unwrap_or(cur.start);
        stream = stream.child(
            row().w_full().justify_center().child(
                Button::new(if s.loading_older {
                    "Loading earlier messages..."
                } else {
                    "Load earlier messages"
                })
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    if !s.loading_older {
                        s.loading_older = true;
                        s.send_cmd(BackendCmd::LoadOlder {
                            id: sid.clone(),
                            before,
                        });
                    }
                })
                .build(k),
            ),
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
                .fill(c.secondary)
                .border(1.0, c.border)
                .child(
                    text("This chat continued in a fresh thread.")
                        .font(k.ty.text_small)
                        .color(c.muted_fg),
                )
                .child(
                    Button::new("Open thread")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut AppState, tx| {
                            s.open_session(next_id.clone(), tx)
                        })
                        .build(k),
                ),
        );
    }

    for block in blocks {
        stream = stream.child(render_block(
            s,
            &cur.session,
            block,
            find_q.as_deref(),
            k,
            c,
        ));
    }

    // Live streaming turn (tools + streaming reply).
    if cur.running || !s.live.tools.is_empty() || !s.live.messages.is_empty() {
        stream = stream.child(render_live_turn(s, k, c));
    }

    // Queued messages waiting to steer into the running turn.
    if let Some(ref queued) = cur.queued {
        for q in queued {
            stream = stream.child(
                row().w_full().justify_end().child(
                    col()
                        .max_w(560.0)
                        .gap(4.0)
                        .px(14.0)
                        .py(10.0)
                        .radius(16.0)
                        .fill(c.user_bubble.alpha(0.75))
                        .border(1.0, c.border)
                        .child(text(&q.text).font(k.ty.body).color(c.fg).wrap())
                        .child(text("Queued").font(k.ty.small).color(c.muted_fg)),
                ),
            );
        }
    }

    // Pending approval / clarify requests (secret requests take over the composer dock).
    for req in &cur.requests {
        if req.method != "secret" {
            stream = stream.child(render_request(s, req, k, c));
        }
    }

    let centered = col().w_full().items_center().child(stream);
    let viewport = col()
        .key("chat-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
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
    k: &Kit,
    c: &NakoColors,
) -> El {
    match block {
        TranscriptBlock::Day { key, label } => row()
            .key(key)
            .w_full()
            .center_y()
            .gap(12.0)
            .py(4.0)
            .child(el().grow(1.0).h(1.0).fill(c.border))
            .child(text(label).font(k.ty.small_medium).color(c.faint_fg))
            .child(el().grow(1.0).h(1.0).fill(c.border)),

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
                .radius(16.0)
                .fill(c.user_bubble)
                .border(
                    if matched { 1.5 } else { 1.0 },
                    if matched { c.primary } else { c.border },
                );

            if !body.is_empty() {
                bubble = bubble.child(
                    text(&body)
                        .font(k.ty.body)
                        .color(c.fg)
                        .wrap()
                        .selectable(true),
                );
            }

            if !images.is_empty() {
                bubble = bubble.child(media_strip(s, session_id, row_id, &images, k, c));
            }

            let mut meta = row().gap(8.0).justify_end();
            if steered {
                meta = meta.child(text("steered").font(k.ty.small).color(c.faint_fg));
            }
            if let Some(ts) = at {
                meta = meta.child(text(format_time(ts)).font(k.ty.small).color(c.faint_fg));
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
                    .border_sides([0.0, 0.0, 0.0, 2.0], c.primary);
            }

            if let Some(title) = sender_title.or(label) {
                msg = msg.child(
                    row()
                        .center_y()
                        .gap(6.0)
                        .child(Badge::new(title).variant(BadgeVariant::Subtle).build(k)),
                );
            }

            if let Some(reason) = reasoning {
                let rkey = format!("reason-{key}");
                let open = s.expanded_reasoning.contains(&rkey);
                let toggle_key = rkey.clone();
                let mut rbox = col()
                    .w_full()
                    .gap(6.0)
                    .px(10.0)
                    .py(7.0)
                    .radius(8.0)
                    .fill(c.card)
                    .border(1.0, c.border)
                    .child(
                        row()
                            .role("button")
                            .label("Toggle reasoning")
                            .focusable(true)
                            .center_y()
                            .gap(6.0)
                            .on_press(move |s: &mut AppState| {
                                if !s.expanded_reasoning.remove(&toggle_key) {
                                    s.expanded_reasoning.insert(toggle_key.clone());
                                }
                            })
                            .child(
                                icon(
                                    if open {
                                        &icons::CHEVRON_DOWN
                                    } else {
                                        &icons::CHEVRON_RIGHT
                                    },
                                    12.0,
                                )
                                .color(c.muted_fg),
                            )
                            .child(text("Thinking").font(k.ty.small_medium).color(c.muted_fg)),
                    );
                if open {
                    rbox = rbox.child(
                        text(reason)
                            .font(k.ty.text_small)
                            .color(c.muted_fg)
                            .wrap()
                            .selectable(true),
                    );
                }
                msg = msg.child(rbox);
            }

            if !body.is_empty() {
                let md = Markdown::new(&body)
                    .selectable(true)
                    .on_link_tx(|_: &mut AppState, url, tx| {
                        let _ = tx.open_url(url);
                    })
                    .build(k)
                    .key(format!("md-{key}"));
                msg = msg.child(md);
            }

            if !files.is_empty() {
                msg = msg.child(media_strip(s, session_id, row_id, &files, k, c));
            }

            for secret_name in secrets {
                msg = msg.child(secret_share_card(s, &secret_name, k, c));
            }

            if let Some(ts) = at {
                msg = msg.child(text(format_time(ts)).font(k.ty.small).color(c.faint_fg));
            }

            msg
        }

        TranscriptBlock::Tools { key, steps } => render_tools_group(s, key, &steps, k, c),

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
                        .color(c.muted_fg)
                        .truncate(),
                );
            if let Some(ts) = at {
                line = line.child(
                    text(format!("· {}", format_time(ts)))
                        .font(k.ty.small)
                        .color(c.faint_fg),
                );
            }
            box_el = box_el.child(line);
            if open && !rest.is_empty() {
                box_el = box_el.child(
                    text(rest)
                        .font(k.ty.small)
                        .color(c.muted_fg)
                        .wrap()
                        .selectable(true),
                );
            }
            box_el
        }

        TranscriptBlock::Handoff { key, note } => col()
            .key(key)
            .w_full()
            .gap(6.0)
            .px(12.0)
            .py(8.0)
            .radius(8.0)
            .fill(c.card)
            .border(1.0, c.border)
            .child(
                text("Continued from previous thread")
                    .font(k.ty.small_medium)
                    .color(c.muted_fg),
            )
            .child(text(note).font(k.ty.text_small).color(c.muted_fg).wrap()),

        TranscriptBlock::Note { key, text: body } => col()
            .key(key)
            .w_full()
            .px(12.0)
            .py(8.0)
            .radius(8.0)
            .fill(c.secondary)
            .border(1.0, c.border)
            .child(
                text(body)
                    .font(k.ty.mono)
                    .color(c.muted_fg)
                    .wrap()
                    .selectable(true),
            ),
    }
}

fn secret_share_card(s: &AppState, name: &str, k: &Kit, c: &NakoColors) -> El {
    let revealed = s.revealed_secrets.get(name);
    let n_rev = name.to_owned();
    let n_copy = name.to_owned();

    let mut card = col()
        .key(format!("secret-card-{name}"))
        .w_full()
        .max_w(420.0)
        .gap(6.0)
        .px(12.0)
        .py(9.0)
        .radius(10.0)
        .fill(c.card)
        .border(1.0, c.border_strong)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(icon(&icons::KEY, 14.0).color(c.primary))
                .child(text(name).font(k.ty.mono).color(c.fg).grow(1.0).truncate())
                .child(
                    Button::new(if revealed.is_some() { "Hide" } else { "Reveal" })
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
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
                .radius(6.0)
                .fill(c.secondary)
                .child(text(val).font(k.ty.mono).color(c.fg).wrap().selectable(true)),
        );
    }

    card
}

fn render_tools_group(
    s: &AppState,
    key: String,
    steps: &[ToolStep],
    k: &Kit,
    c: &NakoColors,
) -> El {
    let open = s.expanded_tools.contains(&key);
    let tkey = key.clone();
    let count = steps.len();
    let summary = if count == 1 {
        let step = &steps[0];
        if step.context.is_empty() {
            step.name.clone()
        } else {
            format!("{} · {}", step.name, step.context)
        }
    } else {
        format!("Used {count} tools")
    };

    let mut box_el = col()
        .key(key)
        .w_full()
        .gap(6.0)
        .px(10.0)
        .py(7.0)
        .radius(8.0)
        .fill(c.card)
        .border(1.0, c.border)
        .child(
            row()
                .role("button")
                .label("Toggle tools")
                .focusable(true)
                .center_y()
                .gap(6.0)
                .on_press(move |s: &mut AppState| {
                    if !s.expanded_tools.remove(&tkey) {
                        s.expanded_tools.insert(tkey.clone());
                    }
                })
                .child(icon(&icons::WRENCH, 12.0).color(c.muted_fg))
                .child(
                    text(summary)
                        .font(k.ty.small_medium)
                        .color(c.muted_fg)
                        .grow(1.0)
                        .truncate(),
                )
                .child(
                    icon(
                        if open {
                            &icons::CHEVRON_DOWN
                        } else {
                            &icons::CHEVRON_RIGHT
                        },
                        12.0,
                    )
                    .color(c.faint_fg),
                ),
        );

    if open {
        let mut inner = col().w_full().gap(4.0).pl(16.0);
        for step in steps {
            let dot_color = match step.state.as_str() {
                "running" => c.status_working,
                "failed" => c.destructive,
                _ => c.status_online,
            };
            inner = inner.child(
                row()
                    .key(step.key.clone())
                    .center_y()
                    .gap(6.0)
                    .child(el().size(6.0, 6.0).radius(3.0).fill(dot_color))
                    .child(text(&step.name).font(k.ty.mono).color(c.fg))
                    .child(
                        text(&step.context)
                            .font(k.ty.small)
                            .color(c.muted_fg)
                            .grow(1.0)
                            .truncate(),
                    ),
            );
        }
        box_el = box_el.child(inner);
    }

    box_el
}

fn render_live_turn(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut live_col = col().key("live-turn").w_full().gap(10.0);

    if !s.live.tools.is_empty() {
        let mut tools_box = col()
            .w_full()
            .gap(5.0)
            .px(10.0)
            .py(8.0)
            .radius(8.0)
            .fill(c.card)
            .border(1.0, c.border);
        for tool in &s.live.tools {
            let dot_color = match tool.state.as_str() {
                "running" => c.status_working,
                "failed" => c.destructive,
                _ => c.status_online,
            };
            tools_box = tools_box.child(
                row()
                    .center_y()
                    .gap(6.0)
                    .child(el().size(6.0, 6.0).radius(3.0).fill(dot_color))
                    .child(text(&tool.name).font(k.ty.mono).color(c.fg))
                    .child(
                        text(&tool.context)
                            .font(k.ty.small)
                            .color(c.muted_fg)
                            .grow(1.0)
                            .truncate(),
                    ),
            );
        }
        live_col = live_col.child(tools_box);
    }

    for msg in &s.live.messages {
        if !msg.text.trim().is_empty() {
            live_col = live_col.child(
                Markdown::new(&msg.text)
                    .streaming(true)
                    .selectable(true)
                    .on_link_tx(|_: &mut AppState, url, tx| {
                        let _ = tx.open_url(url);
                    })
                    .build(k)
                    .key(format!("live-md-{}", msg.id)),
            );
        }
    }

    if s.live.messages.is_empty() {
        live_col = live_col.child(
            row()
                .center_y()
                .gap(8.0)
                .child(Spinner::new().build(k))
                .child(text("Working...").font(k.ty.text_small).color(c.muted_fg)),
        );
    }

    live_col
}

fn media_strip(
    s: &AppState,
    session_id: &str,
    row_id: Option<i64>,
    paths: &[String],
    k: &Kit,
    c: &NakoColors,
) -> El {
    let mut strip = row().w_full().flex_wrap().gap(8.0);
    for path in paths {
        let api_url = file_api_url(session_id, path, row_id);
        let full_url = format!("{}{}", s.origin_str(), api_url);
        let filename = path.rsplit(['/', '\\']).next().unwrap_or(path);

        if is_image_path(path)
            && let Some(img) = s.fetched_images.get(&api_url)
        {
            let open_key = api_url.clone();
            let thumb = el()
                .key(format!("img-{api_url}"))
                .role("button")
                .label(format!("View {filename}"))
                .size(220.0, 150.0)
                .radius(10.0)
                .clip_rounded(10.0)
                .fill(c.card)
                .border(1.0, c.border)
                .pixels_fit(img.pixels(), SurfaceFit::Fit)
                .on_press(move |s: &mut AppState| {
                    s.lightbox_url = Some(open_key.clone());
                });
            strip = strip.child(thumb);
            continue;
        }

        let chip_url = full_url.clone();
        strip = strip.child(
            row()
                .role("button")
                .label(format!("Open {filename}"))
                .focusable(true)
                .center_y()
                .gap(6.0)
                .px(10.0)
                .py(6.0)
                .radius(8.0)
                .fill(c.card)
                .border(1.0, c.border)
                .hover_fill(c.hover)
                .on_press_tx(move |_: &mut AppState, tx| {
                    let _ = tx.open_url(&chip_url);
                })
                .child(icon(&icons::PAPERCLIP, 13.0).color(c.muted_fg))
                .child(text(filename).font(k.ty.text_small).color(c.fg))
                .child(icon(&icons::EXTERNAL, 12.0).color(c.faint_fg)),
        );
    }
    strip
}

fn render_request(s: &AppState, req: &PortalRequest, k: &Kit, c: &NakoColors) -> El {
    match req.method.as_str() {
        "approval" => {
            let mut card = col()
                .key(format!("req-{}", req.id))
                .w_full()
                .gap(10.0)
                .padding(14.0)
                .radius(12.0)
                .fill(c.card)
                .border(1.0, c.status_needs_you.alpha(0.45))
                .child(
                    row()
                        .center_y()
                        .gap(6.0)
                        .child(
                            text("Needs your ok.")
                                .font(k.ty.ui_medium)
                                .color(c.status_needs_you),
                        )
                        .child(
                            text(req.params.description.as_deref().unwrap_or(""))
                                .font(k.ty.ui)
                                .color(c.fg)
                                .wrap(),
                        ),
                );
            if let Some(ref cmd) = req.params.command {
                card = card.child(
                    el().w_full()
                        .padding(10.0)
                        .radius(8.0)
                        .fill(c.secondary)
                        .child(text(cmd).font(k.ty.mono).color(c.fg).wrap()),
                );
            }
            let mut actions = row().flex_wrap().gap(8.0);
            for choice in req.params.choices.iter().flatten() {
                let label = APPROVAL_LABELS
                    .iter()
                    .find(|(k, _)| k == &choice.as_str())
                    .map(|(_, v)| *v)
                    .unwrap_or(choice.as_str());
                let rid = req.id.clone();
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
        "clarify" => {
            let mut card = col()
                .key(format!("req-{}", req.id))
                .w_full()
                .gap(12.0)
                .padding(14.0)
                .radius(12.0)
                .fill(c.card)
                .border(1.0, c.border_strong);
            let questions = req.params.questions.as_deref().unwrap_or(&[]);
            for q in questions {
                let current_val = s
                    .clarify_answers
                    .get(&req.id)
                    .and_then(|m| m.get(&q.qid))
                    .map(|e| e.text.clone())
                    .unwrap_or_default();
                let mut qcol = col()
                    .w_full()
                    .gap(8.0)
                    .child(text(&q.question).font(k.ty.ui_medium).color(c.fg).wrap());
                if let Some(ref choices) = q.choices {
                    let mut chips = row().flex_wrap().gap(6.0);
                    for choice in choices {
                        let rid = req.id.clone();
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
                    .get(&req.id)
                    .and_then(|m| m.get(&q.qid))
                    .cloned()
                    .unwrap_or_default();
                let rid_e = req.id.clone();
                let qid_e = q.qid.clone();
                let rid_s = req.id.clone();
                qcol = qcol.child(
                    TextInput::new(&edit)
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
            let rid_submit = req.id.clone();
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
        _ => el()
            .key(format!("req-{}", req.id))
            .w_full()
            .padding(12.0)
            .radius(10.0)
            .fill(c.card)
            .border(1.0, c.border)
            .child(
                text(format!(
                    "{} request: open in browser to answer this one.",
                    req.method
                ))
                .font(k.ty.text_small)
                .color(c.muted_fg),
            ),
    }
}
