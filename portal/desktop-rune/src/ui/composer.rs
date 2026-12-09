use crate::backend::BackendCmd;
use crate::dictation::format_elapsed;
use crate::icons;
use crate::model::{PortalRequest, source_display_name};
use crate::state::{
    ActivePopover, ActiveRoute, AppState, DictationPhase, SettingsPage, short_model_name,
};
use rune::{
    Color, Cx, El, FileDialogOptions, Key, KeyEvent, ScrollSpec, TextEdit, Tx, col, el, icon, row,
    text,
};
use rune_kit::{
    IconButton, IconButtonVariant, Kit, Placement, Popover, PopupItem, PopupList, TextArea,
    TextInput,
};

#[derive(Clone)]
enum ComposerPopupItem {
    Slash {
        name: String,
        description: String,
        replace_text: String,
    },
    Skill {
        name: String,
        description: String,
        token_start: usize,
        insert: String,
    },
    Mention {
        label: String,
        detail: String,
        token_start: usize,
        insert: String,
    },
}

fn active_popup_items(s: &AppState) -> Vec<ComposerPopupItem> {
    let raw = &s.composer.text;
    let in_chat = matches!(s.route, ActiveRoute::Chat(_));

    // 1. Leading `/` slash commands (only in an open chat, no whitespace yet).
    if in_chat
        && let Some(prefix) = raw
            .strip_prefix('/')
            .filter(|rest| !rest.contains(char::is_whitespace))
    {
        let low = prefix.to_ascii_lowercase();
        let items: Vec<_> = s
            .commands
            .iter()
            .filter(|cmd| {
                !cmd.skill && (low.is_empty() || cmd.name.to_ascii_lowercase().contains(&low))
            })
            .take(7)
            .map(|cmd| ComposerPopupItem::Slash {
                name: format!("/{}", cmd.name),
                description: cmd.description.clone(),
                replace_text: format!("/{} ", cmd.name),
            })
            .collect();
        if !items.is_empty() {
            return items;
        }
    }

    // 2. Trailing `$skill` token anywhere in the composer.
    if let Some((start, token)) = last_token_starting_with(raw, '$') {
        let low = token.to_ascii_lowercase();
        let items: Vec<_> = s
            .commands
            .iter()
            .filter(|cmd| {
                cmd.skill && (low.is_empty() || cmd.name.to_ascii_lowercase().contains(&low))
            })
            .take(7)
            .map(|cmd| ComposerPopupItem::Skill {
                name: format!("${}", cmd.name),
                description: cmd.description.clone(),
                token_start: start,
                insert: format!("${} ", cmd.name),
            })
            .collect();
        if !items.is_empty() {
            return items;
        }
    }

    // 3. Trailing `@mention` token for chats & groups (`@session:<id>`, `@group:<id>`).
    if let Some((start, token)) = last_token_starting_with(raw, '@') {
        let low = token.to_ascii_lowercase();
        let mut items = Vec::new();
        for g in &s.groups {
            if low.is_empty()
                || g.name.to_ascii_lowercase().contains(&low)
                || g.id.to_ascii_lowercase().contains(&low)
            {
                items.push(ComposerPopupItem::Mention {
                    label: g.name.clone(),
                    detail: format!("group · @group:{}", g.id),
                    token_start: start,
                    insert: format!("@group:{} ", g.id),
                });
            }
        }
        let current_id = match &s.route {
            ActiveRoute::Chat(id) => Some(id.as_str()),
            _ => None,
        };
        for row in &s.sessions {
            if row.is_notifications() || current_id == Some(row.id.as_str()) {
                continue;
            }
            if low.is_empty()
                || row.title.to_ascii_lowercase().contains(&low)
                || row.id.to_ascii_lowercase().contains(&low)
            {
                items.push(ComposerPopupItem::Mention {
                    label: row.title.clone(),
                    detail: format!("chat · @session:{}", row.id),
                    token_start: start,
                    insert: format!("@session:{} ", row.id),
                });
            }
            if items.len() >= 7 {
                break;
            }
        }
        if !items.is_empty() {
            return items;
        }
    }

    Vec::new()
}

fn last_token_starting_with(text: &str, sigil: char) -> Option<(usize, &str)> {
    if text.ends_with(char::is_whitespace) {
        return None;
    }
    let start = text
        .rfind(char::is_whitespace)
        .map(|i| i + 1)
        .unwrap_or(0);
    let token = &text[start..];
    token.strip_prefix(sigil).map(|rest| (start, rest))
}

fn apply_popup_item(s: &mut AppState, item: &ComposerPopupItem) {
    match item {
        ComposerPopupItem::Slash { replace_text, .. } => {
            s.composer = TextEdit::new(replace_text.clone());
        }
        ComposerPopupItem::Skill {
            token_start,
            insert,
            ..
        }
        | ComposerPopupItem::Mention {
            token_start,
            insert,
            ..
        } => {
            let mut next =
                s.composer.text[..(*token_start).min(s.composer.text.len())].to_owned();
            next.push_str(insert);
            s.composer = TextEdit::new(next);
        }
    }
    s.composer.focused = true;
    s.composer_menu_idx = 0;
}

fn handle_composer_keys(s: &mut AppState, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    let items = active_popup_items(s);
    if items.is_empty() {
        return false;
    }
    match ev.key {
        Key::Down => {
            s.composer_menu_idx = (s.composer_menu_idx + 1) % items.len();
            true
        }
        Key::Up => {
            s.composer_menu_idx = if s.composer_menu_idx == 0 {
                items.len() - 1
            } else {
                s.composer_menu_idx - 1
            };
            true
        }
        Key::Tab | Key::Enter if !ev.mods.shift => {
            let idx = s.composer_menu_idx.min(items.len() - 1);
            let picked = items[idx].clone();
            apply_popup_item(s, &picked);
            true
        }
        Key::Escape => {
            s.composer_menu_idx = 0;
            false
        }
        _ => false,
    }
}

pub fn view(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) -> El {
    let (vw, _) = cx.window_size();
    let phone = super::is_phone(cx);
    let safe = cx.safe_area();
    let pad_x = if phone { 10.0 } else { 16.0 };
    let pad_b = 12.0 + safe[2].max(cx.keyboard_inset());

    let matching_current = match &s.route {
        ActiveRoute::Chat(id) => s.current.as_ref().filter(|cur| &cur.session == id),
        _ => None,
    };

    // 1. Read-only chats (Slack, Discord, Cron, etc.) show a read-only banner instead of a composer.
    if let Some(cur) = matching_current
        && cur.is_read_only()
    {
        super::clear_composer_rect();
        let raw_src = cur.source.as_deref().unwrap_or("external");
        let src = source_display_name(raw_src);
        let mut inner = row()
            .w_full()
            .max_w(780.0)
            .center()
            .gap(8.0)
            .px(16.0)
            .py(12.0)
            .radius(20.0)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_base);
        if let Some(mark) = icons::source_mark(s, raw_src, 14.0, k) {
            inner = inner.child(mark);
        }
        inner = inner.child(
            text(format!("Read-only, from {src}"))
                .font(k.ty.text_small)
                .color(k.c.text_muted),
        );
        return col()
            .key("composer-readonly")
            .w_full()
            .items_center()
            .pl(pad_x + safe[3])
            .pr(pad_x + safe[1])
            .pt(12.0)
            .pb(pad_b)
            .child(inner);
    }

    // 2. Pending secret request takes over the composer (matching Portal web SecretDock).
    if let Some(cur) = matching_current
        && let Some(req) = cur.requests.iter().find(|r| r.method == "secret")
    {
        return secret_dock_view(s, req, k, pad_x, safe, pad_b);
    }

    let mini_target = super::group_dock::active_mini_thread(s);
    let running = if let Some((_, mt)) = mini_target {
        mt.status == "working" || s.mini_threads.get(&mt.id).is_some_and(|c| c.running)
    } else {
        matching_current.is_some_and(|cur| cur.running)
    };
    let has_text = !s.composer.text.trim().is_empty() || !s.attachments.is_empty();
    let offline = !s.connected && !s.demo_mode;

    // Native rune-kit PopupList for `/` commands, `$` skills, or `@` mentions.
    let popup_items = active_popup_items(s);
    if !popup_items.is_empty() {
        let active_idx = s.composer_menu_idx.min(popup_items.len() - 1);
        let items_for_choose = popup_items.clone();
        let rows: Vec<PopupItem> = popup_items
            .iter()
            .enumerate()
            .map(|(i, item)| {
                let (title, detail) = match item {
                    ComposerPopupItem::Slash {
                        name, description, ..
                    }
                    | ComposerPopupItem::Skill {
                        name, description, ..
                    } => (name.as_str(), description.as_str()),
                    ComposerPopupItem::Mention { label, detail, .. } => {
                        (label.as_str(), detail.as_str())
                    }
                };
                PopupItem::new(i.to_string(), title)
                    .label_with(text(title).font(k.ty.mono).color(k.c.text_accent))
                    .description(detail)
            })
            .collect();

        let popup_w = (vw - 24.0).clamp(220.0, 420.0);
        PopupList::<AppState>::new("composer-popup", "composer-pill")
            .open(true)
            .placement(Placement::TopStart)
            .gutter(6.0)
            .width(popup_w)
            .max_height(240.0)
            .items(rows)
            .active(Some(active_idx))
            .non_blocking_dismiss(true)
            .on_active(|s, i| s.composer_menu_idx = i)
            .on_choose(move |s, id, _| {
                if let Ok(idx) = id.parse::<usize>()
                    && let Some(picked) = items_for_choose.get(idx)
                {
                    apply_popup_item(s, picked);
                }
            })
            .build(k, layer);
    }

    // Always-mounted keyed attachment slot above the input so the composer pill grows smoothly
    // upward while clipping the entering/exiting chips away from the text editor.
    let mut attach_slot = col()
        .key("composer-attachments")
        .w_full()
        .clip_soft(0.0);
    if s.attachments.is_empty() {
        attach_slot = attach_slot.h(0.0);
    } else {
        let mut strip = row()
            .key("composer-attachments-strip")
            .w_full()
            .flex_wrap()
            .gap(6.0)
            .px(10.0)
            .pt(6.0)
            .pb(2.0);
        for (idx, item) in s.attachments.iter().enumerate() {
            strip = strip.child(
                row()
                    .key(format!("att-{}", item.key))
                    .center_y()
                    .gap(6.0)
                    .px(8.0)
                    .py(4.0)
                    .radius(8.0)
                    .fill(k.c.layer_02)
                    .border(1.0, k.c.border_base)
                    .child(icon(&icons::PAPERCLIP, 12.0).color(k.c.icon_muted))
                    .child(text(&item.name).font(k.ty.small).color(k.c.text_base))
                    .child(
                        el().role("button")
                            .label(format!("Remove {}", item.name))
                            .size(16.0, 16.0)
                            .radius(4.0)
                            .center()
                            .hover_fill(k.c.hover)
                            .on_press(move |s: &mut AppState| s.remove_attachment(idx))
                            .child(icon(&icons::CLOSE, 10.0).color(k.c.icon_muted)),
                    ),
            );
        }
        attach_slot = attach_slot.child(strip);
    }

    let placeholder = if offline {
        "Nako is offline...".to_owned()
    } else if let Some((_, mt)) = mini_target {
        format!("Message {}…", mt.title)
    } else if running {
        "Steer or queue a message".to_owned()
    } else if matches!(s.route, ActiveRoute::NewChat) {
        "what are we working on?".to_owned()
    } else {
        "Message".to_owned()
    };

    let editor = TextArea::new(&s.composer)
        .width(None)
        .placeholder(placeholder)
        .label("Message composer")
        .plain()
        .auto_grow(2, 8)
        .max_height(180.0)
        .scroll_bar(true)
        .on_edit(|s: &mut AppState| &mut s.composer)
        .on_input_paste(|s: &mut AppState, content, _| s.handle_clipboard_paste(content))
        .on_change(|s: &mut AppState, _| {
            s.composer_menu_idx = 0;
        })
        .on_key_preview(handle_composer_keys)
        .on_submit(|s: &mut AppState, tx| s.send_composer(tx))
        .build(k)
        .key("composer-input");

    let attach_btn = IconButton::new(&icons::PAPERCLIP)
        .variant(IconButtonVariant::Ghost)
        .label("Attach files")
        .on_press_tx(|_: &mut AppState, tx| {
            tx.pick_files(FileDialogOptions::default(), |s: &mut AppState, res, _| {
                match res {
                    Ok(Some(handles)) => s.add_attachment_handles(&handles),
                    Ok(None) => {}
                    Err(err) => {
                        s.banner_error = Some(format!("Could not open file picker: {err}"));
                    }
                }
            });
        })
        .build(k);

    let model_btn = model_trigger(s, k, vw, layer, running);

    let mut left_controls = row()
        .min_w(0.0)
        .shrink()
        .center_y()
        .gap(4.0)
        .child(attach_btn)
        .child(model_btn);

    if s.active_preset().is_none()
        && let Some(mc) = s.active_model_choice()
    {
        if let Some(ref efforts) = mc.efforts
            && !efforts.is_empty()
        {
            left_controls = left_controls.child(effort_chip(
                s,
                mc.effort.as_deref().unwrap_or(""),
                efforts,
                running,
                k,
                layer,
            ));
        }
        if let Some(ref speeds) = mc.speeds
            && speeds.len() > 1
        {
            left_controls = left_controls.child(speed_chip(
                s,
                mc.speed.as_deref().unwrap_or(""),
                speeds,
                running,
                k,
                layer,
            ));
        }
    }

    let mut right_btns = row().center_y().gap(6.0);
    if running {
        right_btns = right_btns.child(
            el().key("stop-btn")
                .role("button")
                .label("Stop turn")
                .focusable(true)
                .size(30.0, 30.0)
                .radius(15.0)
                .center()
                .fill(k.c.layer_02)
                .border(1.0, k.c.border_strong)
                .hover_fill(k.c.danger.bg)
                .on_press(|s: &mut AppState| s.stop_turn())
                .child(icon(&icons::STOP_SQUARE, 12.0).color(k.c.text_base)),
        );
    }

    let send_enabled = has_text && !offline;
    let send_btn = el()
        .key("send-btn")
        .role("button")
        .label("Send message")
        .focusable(send_enabled)
        .size(30.0, 30.0)
        .radius(15.0)
        .center()
        .fill(if send_enabled {
            k.c.bg_accent
        } else {
            k.c.layer_02
        })
        .hover_fill(if send_enabled {
            k.c.bg_accent.alpha(0.88)
        } else {
            k.c.layer_02
        })
        .on_press_tx(move |s: &mut AppState, tx| {
            if send_enabled {
                s.send_composer(tx);
            }
        })
        .child(icon(&icons::ARROW_UP, 15.0).color(if send_enabled {
            k.c.submit_icon
        } else {
            k.c.icon_faint
        }));

    if s.dictation_enabled() {
        match s.dictation.phase {
            DictationPhase::Recording => {
                let level = s.dictation.level.clamp(0.0, 1.0);
                let bar_h = |weight: f32| (14.0 * (0.28 + level * weight).clamp(0.28, 1.0)).round();
                let cancel_btn = el()
                    .key("dictation-cancel-btn")
                    .role("button")
                    .label("Cancel dictation")
                    .focusable(true)
                    .size(30.0, 30.0)
                    .radius(15.0)
                    .center()
                    .hover_fill(k.c.hover)
                    .on_press(|s: &mut AppState| s.cancel_dictation())
                    .child(icon(&icons::CLOSE, 15.0).color(k.c.icon_muted));

                let pill = row()
                    .key("dictation-recording")
                    .center_y()
                    .h(30.0)
                    .gap(8.0)
                    .px(10.0)
                    .radius(15.0)
                    .fill(k.c.layer_02)
                    .border(1.0, k.c.border_base)
                    .child(el().size(7.0, 7.0).radius(4.0).fill(k.c.danger.fg))
                    .child(
                        text(format_elapsed(s.dictation.elapsed_secs))
                            .font(k.ty.small_medium)
                            .color(k.c.text_base),
                    )
                    .child(
                        row()
                            .center_y()
                            .h(14.0)
                            .gap(2.0)
                            .child(
                                el().size(2.0, bar_h(0.75))
                                    .radius(1.0)
                                    .fill(k.c.text_muted),
                            )
                            .child(
                                el().size(2.0, bar_h(1.15))
                                    .radius(1.0)
                                    .fill(k.c.text_base),
                            )
                            .child(
                                el().size(2.0, bar_h(0.85))
                                    .radius(1.0)
                                    .fill(k.c.text_muted),
                            ),
                    );

                let finish_btn = el()
                    .key("dictation-finish-btn")
                    .role("button")
                    .label("Finish dictation")
                    .focusable(true)
                    .size(30.0, 30.0)
                    .radius(15.0)
                    .center()
                    .fill(k.c.bg_accent)
                    .hover_fill(k.c.bg_accent.alpha(0.88))
                    .on_press_tx(|s: &mut AppState, tx| s.finish_dictation(tx))
                    .child(icon(&icons::CHECK, 15.0).color(k.c.submit_icon));

                right_btns = right_btns
                    .child(cancel_btn)
                    .child(pill)
                    .child(finish_btn);
            }
            DictationPhase::Starting | DictationPhase::Transcribing => {
                let label = if s.dictation.phase == DictationPhase::Starting {
                    "Starting microphone"
                } else {
                    "Transcribing dictation"
                };
                let busy_btn = el()
                    .key("dictation-busy-btn")
                    .role("button")
                    .label(label)
                    .focusable(false)
                    .size(30.0, 30.0)
                    .radius(15.0)
                    .center()
                    .fill(k.c.layer_02)
                    .child(icon(&icons::LOADER, 15.0).color(k.c.icon_muted));
                right_btns = right_btns.child(busy_btn).child(send_btn);
            }
            DictationPhase::Idle => {
                let preparing = s.dictation_preparing();
                let mic_enabled = !offline && !preparing;
                let mic_btn = el()
                    .key("dictation-mic-btn")
                    .role("button")
                    .label(if preparing {
                        "Preparing dictation model"
                    } else {
                        "Dictate"
                    })
                    .focusable(mic_enabled)
                    .size(30.0, 30.0)
                    .radius(15.0)
                    .center()
                    .hover_fill(if mic_enabled {
                        k.c.hover
                    } else {
                        Color::TRANSPARENT
                    })
                    .on_press(move |s: &mut AppState| {
                        if mic_enabled {
                            s.start_dictation();
                        }
                    })
                    .child(
                        icon(
                            if preparing {
                                &icons::LOADER
                            } else {
                                &icons::MIC
                            },
                            15.0,
                        )
                        .color(if mic_enabled {
                            k.c.icon_muted
                        } else {
                            k.c.icon_faint
                        }),
                    );
                right_btns = right_btns.child(mic_btn).child(send_btn);
            }
        }
    } else {
        right_btns = right_btns.child(send_btn);
    }

    let controls_row = row()
        .key("composer-controls")
        .w_full()
        .center_y()
        .gap(6.0)
        .px(6.0)
        .py(4.0)
        .child(left_controls)
        .child(el().grow(1.0))
        .child(right_btns);

    let set_composer_rect = super::composer_rect_writer();
    let group_top =
        super::group_dock::top_section(s, cx.is_reduced_motion() || cx.system_reduced_motion(), k);
    let mut pill = col()
        .key("composer-pill")
        .w_full()
        .max_w(780.0)
        .radius(22.0)
        .clip_rounded(22.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_strong)
        .on_layout_any(move |rect, tx| {
            set_composer_rect(rect);
            tx.live_only();
        });
    if let Some(top) = group_top {
        pill = pill.child(top);
    }
    pill = pill.child(
        col()
            .key("composer-body")
            .w_full()
            .padding(6.0)
            .child(attach_slot)
            .child(
                el().key("composer-editor-wrap")
                    .w_full()
                    .px(4.0)
                    .pb(2.0)
                    .child(editor),
            )
            .child(controls_row),
    );

    col()
        .key("composer-dock")
        .w_full()
        .items_center()
        .gap(6.0)
        .pl(pad_x + safe[3])
        .pr(pad_x + safe[1])
        .pt(12.0)
        .pb(pad_b)
        .child(pill)
}

fn secret_dock_view(
    s: &AppState,
    req: &PortalRequest,
    k: &Kit,
    pad_x: f32,
    safe: [f32; 4],
    pad_b: f32,
) -> El {
    let name = req.params.name.as_deref().unwrap_or("SECRET");
    let note = req.params.note.as_deref().unwrap_or("");
    let replace = req.params.replace.unwrap_or(false);
    let has_value = !s.secret_dock_input.text.is_empty();
    let req_id_decline = req.id.clone();
    let req_id_submit = req.id.clone();
    let req_id_btn = req.id.clone();

    let mut top = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .px(10.0)
        .pt(6.0)
        .child(icon(&icons::KEY_ROUND, 15.0).color(k.c.icon_accent))
        .child(text(name).font(k.ty.mono).color(k.c.text_base));
    if replace {
        top = top.child(text("new value").font(k.ty.small).color(k.c.text_muted));
    }
    if !note.is_empty() {
        top = top.child(
            text(note)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .grow(1.0)
                .truncate(),
        );
    } else {
        top = top.child(el().grow(1.0));
    }
    top = top.child(
        IconButton::new(&icons::CLOSE)
            .variant(IconButtonVariant::Ghost)
            .label("Not now")
            .on_press(move |s: &mut AppState| s.answer_secret(req_id_decline.clone(), None))
            .build(k),
    );

    let input = TextInput::new(&s.secret_dock_input)
        .width(None)
        .placeholder("Paste the secret")
        .label(format!("Secret value for {name}"))
        .secure()
        .revealed(s.secret_dock_revealed)
        .on_edit(|s: &mut AppState| &mut s.secret_dock_input)
        .on_submit(move |s: &mut AppState, _| {
            let val = s.secret_dock_input.text.clone();
            if !val.is_empty() {
                s.answer_secret(req_id_submit.clone(), Some(val));
            }
        })
        .build(k)
        .key("secret-dock-input");

    let eye = IconButton::new(if s.secret_dock_revealed {
        &icons::EYE_OFF
    } else {
        &icons::EYE
    })
    .variant(IconButtonVariant::Ghost)
    .label(if s.secret_dock_revealed {
        "Hide secret"
    } else {
        "Show secret"
    })
    .on_press(|s: &mut AppState| s.secret_dock_revealed = !s.secret_dock_revealed)
    .build(k);

    let save_btn = el()
        .key("secret-save-btn")
        .role("button")
        .label("Save secret")
        .focusable(has_value)
        .size(30.0, 30.0)
        .radius(15.0)
        .center()
        .fill(if has_value {
            k.c.bg_accent
        } else {
            k.c.layer_02
        })
        .on_press(move |s: &mut AppState| {
            let val = s.secret_dock_input.text.clone();
            if !val.is_empty() {
                s.answer_secret(req_id_btn.clone(), Some(val));
            }
        })
        .child(icon(&icons::ARROW_UP, 15.0).color(if has_value {
            k.c.submit_icon
        } else {
            k.c.icon_faint
        }));

    let bottom = row()
        .w_full()
        .center_y()
        .gap(6.0)
        .px(10.0)
        .pb(6.0)
        .child(el().grow(1.0).min_w(0.0).child(input))
        .child(eye)
        .child(save_btn);

    let set_composer_rect = super::composer_rect_writer();
    col()
        .key("secret-dock")
        .w_full()
        .items_center()
        .pl(pad_x + safe[3])
        .pr(pad_x + safe[1])
        .pt(12.0)
        .pb(pad_b)
        .child(
            col()
                .w_full()
                .max_w(780.0)
                .gap(8.0)
                .padding(6.0)
                .radius(22.0)
                .fill(k.c.layer_01)
                .border(1.0, k.c.bg_accent.alpha(0.5))
                .on_layout_any(move |rect, tx| {
                    set_composer_rect(rect);
                    tx.live_only();
                })
                .child(top)
                .child(bottom),
        )
}

fn model_trigger(s: &AppState, k: &Kit, vw: f32, layer: &mut Vec<El>, disabled: bool) -> El {
    let open = matches!(s.popover, ActivePopover::ModelPicker);
    let label = s.active_model_label();
    let active_provider = s
        .active_model_choice()
        .map(|c| c.provider)
        .unwrap_or_default();

    let mut trigger = row()
        .key("model-picker-trigger")
        .role("button")
        .label("Choose model")
        .focusable(!disabled)
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(5.0)
        .radius(999.0)
        .hover_fill(if disabled {
            Color::TRANSPARENT
        } else {
            k.c.hover
        })
        .on_press(move |s: &mut AppState| {
            if !disabled {
                let next = !matches!(s.popover, ActivePopover::ModelPicker);
                s.close_popovers();
                if next {
                    s.popover = ActivePopover::ModelPicker;
                    if !s.demo_mode {
                        s.send_cmd(BackendCmd::RefreshModelPicks);
                    }
                }
            }
        });

    if s.active_preset().is_none()
        && let Some(mark) = icons::provider_mark(s, &active_provider, 14.0, k)
    {
        trigger = trigger.child(mark);
    }

    trigger = trigger
        .min_w(0.0)
        .shrink()
        .child(
            text(label)
                .font(k.ty.small_medium)
                .color(if disabled {
                    k.c.text_faint
                } else {
                    k.c.text_muted
                })
                .shrink()
                .min_w(0.0)
                .truncate(),
        )
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(k.c.icon_faint));

    let pop = build_model_popover_body(s, k);
    let pop_w = (vw - 24.0).clamp(220.0, 320.0);

    Popover::new("model-picker")
        .trigger(trigger)
        .open(open)
        .placement(Placement::TopStart)
        .width(pop_w)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(pop)
        .build(k, layer)
}

fn build_model_popover_body(s: &AppState, k: &Kit) -> El {
    let choice = s.active_model_choice();
    let overridden = choice.as_ref().and_then(|m| m.overridden).unwrap_or(false);

    let mut header = row()
        .w_full()
        .center_y()
        .justify_between()
        .child(text("This chat").font(k.ty.small_medium).color(k.c.text_muted));
    if overridden {
        header = header.child(
            el().role("button")
                .label("Use default model")
                .focusable(true)
                .px(6.0)
                .py(2.0)
                .radius(5.0)
                .hover_fill(k.c.hover)
                .on_press(|s: &mut AppState| s.reset_chat_model())
                .child(text("use default").font(k.ty.small).color(k.c.text_accent)),
        );
    }

    let mut pop = col().w_full().gap(8.0).child(header).child(
        TextInput::new(&s.model_filter)
            .width(None)
            .placeholder("Search models or presets...")
            .label("Filter models")
            .on_edit(|s: &mut AppState| &mut s.model_filter)
            .build(k)
            .key("model-filter-input"),
    );

    let filter = s.model_filter.text.trim().to_ascii_lowercase();
    let mut list = col()
        .w_full()
        .max_h(260.0)
        .gap(3.0)
        .scroll(ScrollSpec::default());

    if !s.model_picks.presets.is_empty() {
        let matching_presets: Vec<_> = s
            .model_picks
            .presets
            .iter()
            .filter(|p| {
                filter.is_empty()
                    || p.name.to_ascii_lowercase().contains(&filter)
                    || p.pick.model.to_ascii_lowercase().contains(&filter)
            })
            .collect();
        if !matching_presets.is_empty() {
            list = list.child(
                text("Presets")
                    .font(k.ty.small_medium)
                    .color(k.c.text_faint)
                    .px(6.0)
                    .py(2.0),
            );
            for preset in matching_presets {
                let active = choice
                    .as_ref()
                    .and_then(|m| m.preset_id.as_deref())
                    == Some(preset.id.as_str());
                let p_clone = preset.clone();
                let title = if preset.icon.is_empty() {
                    preset.name.clone()
                } else {
                    format!("{} {}", preset.icon, preset.name)
                };
                list = list.child(
                    row()
                        .key(format!("mp-preset-{}", preset.id))
                        .role("button")
                        .label(&preset.name)
                        .focusable(true)
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .px(8.0)
                        .py(6.0)
                        .radius(6.0)
                        .fill(if active {
                            k.c.pressed
                        } else {
                            Color::TRANSPARENT
                        })
                        .hover_fill(if active { k.c.pressed } else { k.c.hover })
                        .on_press(move |s: &mut AppState| s.pick_preset(&p_clone))
                        .child(
                            col()
                                .grow(1.0)
                                .min_w(0.0)
                                .gap(1.0)
                                .child(
                                    text(title)
                                        .font(k.ty.text_small)
                                        .color(k.c.text_base)
                                        .truncate(),
                                )
                                .child(
                                    text(preset.details())
                                        .font(k.ty.small)
                                        .color(k.c.text_muted)
                                        .truncate(),
                                ),
                        )
                        .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base))),
                );
            }
        }
    }

    if let Some(ref mc) = choice {
        let favs: Vec<_> = s
            .model_picks
            .favorites
            .iter()
            .filter(|f| {
                filter.is_empty()
                    || f.model.to_ascii_lowercase().contains(&filter)
                    || f.provider.to_ascii_lowercase().contains(&filter)
            })
            .collect();
        if !favs.is_empty() {
            list = list.child(
                text("Favorites")
                    .font(k.ty.small_medium)
                    .color(k.c.text_faint)
                    .px(6.0)
                    .py(2.0),
            );
            for fav in favs {
                let is_active = mc.model == fav.model
                    && crate::model::model_provider_key(&mc.provider)
                        == crate::model::model_provider_key(&fav.provider);
                list = list.child(model_row(s, &fav.provider, &fav.model, is_active, true, k));
            }
        }

        for prov in mc.providers.iter().flatten() {
            let matching: Vec<_> = prov
                .models
                .iter()
                .filter(|m| {
                    filter.is_empty()
                        || m.to_ascii_lowercase().contains(&filter)
                        || prov.label.to_ascii_lowercase().contains(&filter)
                })
                .collect();
            if matching.is_empty() {
                continue;
            }
            let mut prov_hdr = row().center_y().gap(6.0).px(6.0).pt(6.0).pb(2.0);
            if let Some(mark) = icons::provider_mark(s, &prov.provider, 13.0, k) {
                prov_hdr = prov_hdr.child(mark);
            }
            prov_hdr = prov_hdr.child(
                text(&prov.label)
                    .font(k.ty.small_medium)
                    .color(k.c.text_faint),
            );
            list = list.child(prov_hdr);
            for model_name in matching {
                let is_active = mc.model == *model_name && mc.provider == prov.provider;
                let starred = s.is_favorite(&prov.provider, model_name);
                list = list.child(model_row(
                    s,
                    &prov.provider,
                    model_name,
                    is_active,
                    starred,
                    k,
                ));
            }
        }
        pop = pop.child(list);
    } else {
        pop = pop.child(
            text("Loading models...")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
        );
    }

    pop = pop.child(
        row()
            .w_full()
            .pt(6.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
            .child(
                el().role("button")
                    .label("Manage presets")
                    .focusable(true)
                    .px(6.0)
                    .py(4.0)
                    .radius(6.0)
                    .hover_fill(k.c.hover)
                    .on_press_tx(|s: &mut AppState, tx| {
                        s.open_settings(SettingsPage::Models, tx);
                    })
                    .child(text("Manage presets...").font(k.ty.small).color(k.c.text_muted)),
            ),
    );

    pop
}

fn model_row(
    s: &AppState,
    provider: &str,
    model_name: &str,
    is_active: bool,
    starred: bool,
    k: &Kit,
) -> El {
    let p_pick = provider.to_owned();
    let m_pick = model_name.to_owned();
    let p_star = provider.to_owned();
    let m_star = model_name.to_owned();
    let mut pick_btn = row()
        .role("button")
        .label(model_name)
        .focusable(true)
        .grow(1.0)
        .min_w(0.0)
        .center_y()
        .gap(6.0)
        .px(8.0)
        .py(6.0)
        .radius(6.0)
        .fill(if is_active {
            k.c.pressed
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(if is_active { k.c.pressed } else { k.c.hover })
        .on_press(move |s: &mut AppState| s.pick_model(p_pick.clone(), m_pick.clone()));

    if let Some(mark) = icons::provider_mark(s, provider, 13.0, k) {
        pick_btn = pick_btn.child(mark);
    }

    pick_btn = pick_btn
        .child(
            text(short_model_name(model_name))
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .grow(1.0)
                .truncate(),
        )
        .children(is_active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base)));

    row()
        .w_full()
        .center_y()
        .gap(4.0)
        .child(pick_btn)
        .child(
            el().role("button")
                .label(if starred {
                    "Remove favorite"
                } else {
                    "Add favorite"
                })
                .focusable(true)
                .size(26.0, 26.0)
                .radius(6.0)
                .center()
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| {
                    s.toggle_favorite(p_star.clone(), m_star.clone());
                })
                .child(
                    icon(
                        if starred {
                            &icons::STAR_FILLED
                        } else {
                            &icons::STAR
                        },
                        13.0,
                    )
                    .color(if starred {
                        k.c.icon_accent
                    } else {
                        k.c.icon_faint
                    }),
                ),
        )
}

fn effort_chip(
    s: &AppState,
    current: &str,
    efforts: &[String],
    disabled: bool,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let open = matches!(s.popover, ActivePopover::EffortPicker);
    let label = if current.is_empty() {
        "effort".to_owned()
    } else {
        current.to_owned()
    };
    let trigger = row()
        .key("effort-chip-trigger")
        .role("button")
        .label("Reasoning effort")
        .focusable(!disabled)
        .center_y()
        .gap(4.0)
        .px(8.0)
        .py(5.0)
        .radius(999.0)
        .hover_fill(k.c.hover)
        .on_press(move |s: &mut AppState| {
            if !disabled {
                let next = !matches!(s.popover, ActivePopover::EffortPicker);
                s.close_popovers();
                if next {
                    s.popover = ActivePopover::EffortPicker;
                }
            }
        })
        .child(text(label).font(k.ty.small).color(k.c.text_muted))
        .child(icon(&icons::CHEVRON_DOWN, 10.0).color(k.c.icon_faint));

    let mut list = col().w_full().gap(2.0);
    for opt in std::iter::once("default").chain(efforts.iter().map(String::as_str)) {
        let active = (opt == "default" && current.is_empty()) || opt == current;
        let val = opt.to_owned();
        list = list.child(
            row()
                .role("button")
                .label(format!("Effort {opt}"))
                .focusable(true)
                .w_full()
                .center_y()
                .gap(6.0)
                .px(8.0)
                .py(6.0)
                .radius(6.0)
                .fill(if active {
                    k.c.pressed
                } else {
                    Color::TRANSPARENT
                })
                .hover_fill(if active { k.c.pressed } else { k.c.hover })
                .on_press(move |s: &mut AppState| s.pick_effort(val.clone()))
                .child(
                    text(opt)
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .truncate(),
                )
                .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base))),
        );
    }

    Popover::new("effort-popover")
        .trigger(trigger)
        .open(open)
        .placement(Placement::TopStart)
        .width(150.0)
        .padding(6.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(list)
        .build(k, layer)
}

fn speed_chip(
    s: &AppState,
    current: &str,
    speeds: &[String],
    disabled: bool,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let open = matches!(s.popover, ActivePopover::SpeedPicker);
    let label = if current.is_empty() {
        "speed".to_owned()
    } else {
        current.to_owned()
    };
    let trigger = row()
        .key("speed-chip-trigger")
        .role("button")
        .label("Generation speed")
        .focusable(!disabled)
        .center_y()
        .gap(4.0)
        .px(8.0)
        .py(5.0)
        .radius(999.0)
        .hover_fill(k.c.hover)
        .on_press(move |s: &mut AppState| {
            if !disabled {
                let next = !matches!(s.popover, ActivePopover::SpeedPicker);
                s.close_popovers();
                if next {
                    s.popover = ActivePopover::SpeedPicker;
                }
            }
        })
        .child(text(label).font(k.ty.small).color(k.c.text_muted))
        .child(icon(&icons::CHEVRON_DOWN, 10.0).color(k.c.icon_faint));

    let mut list = col().w_full().gap(2.0);
    for opt in std::iter::once("default").chain(speeds.iter().map(String::as_str)) {
        let active = (opt == "default" && current.is_empty()) || opt == current;
        let val = opt.to_owned();
        list = list.child(
            row()
                .role("button")
                .label(format!("Speed {opt}"))
                .focusable(true)
                .w_full()
                .center_y()
                .gap(6.0)
                .px(8.0)
                .py(6.0)
                .radius(6.0)
                .fill(if active {
                    k.c.pressed
                } else {
                    Color::TRANSPARENT
                })
                .hover_fill(if active { k.c.pressed } else { k.c.hover })
                .on_press(move |s: &mut AppState| s.pick_speed(val.clone()))
                .child(
                    text(opt)
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .truncate(),
                )
                .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base))),
        );
    }

    Popover::new("speed-popover")
        .trigger(trigger)
        .open(open)
        .placement(Placement::TopStart)
        .width(150.0)
        .padding(6.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(list)
        .build(k, layer)
}
