use crate::backend::BackendCmd;
use crate::icons;
use crate::model::format_datetime;
use crate::state::{AppState, short_model_name};
use crate::theme::NakoColors;
use rune::{El, ScrollSpec, SurfaceFit, TextEdit, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Dialog, Kit, Spinner, TextArea,
    TextInput,
};

pub fn build_dialogs(s: &AppState, k: &Kit, c: &NakoColors, layer: &mut Vec<El>) {
    // 1. Chat search + archived chats dialog (Ctrl/Cmd+K)
    if s.search_open {
        let mut results = col()
            .w_full()
            .max_h(360.0)
            .gap(4.0)
            .scroll(ScrollSpec::default());

        let q = s.search_input.text.trim();
        if s.search_loading {
            results = results.child(
                row()
                    .center_y()
                    .gap(8.0)
                    .padding(10.0)
                    .child(Spinner::new().build(k))
                    .child(text("Searching...").font(k.ty.text_small).color(c.muted_fg)),
            );
        } else if q.len() >= 2 {
            if s.search_hits.is_empty() {
                results = results.child(
                    el().padding(10.0).child(
                        text("No matching chats")
                            .font(k.ty.text_small)
                            .color(c.muted_fg),
                    ),
                );
            } else {
                for hit in &s.search_hits {
                    let id = hit.id.clone();
                    let mut top = row()
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .child(
                            text(&hit.title)
                                .font(k.ty.ui_medium)
                                .color(c.fg)
                                .grow(1.0)
                                .truncate(),
                        );
                    if hit.archived {
                        top = top.child(
                            Badge::new("archived")
                                .variant(BadgeVariant::Subtle)
                                .build(k),
                        );
                    }
                    results = results.child(
                        col()
                            .key(format!("sr-{}", hit.id))
                            .role("button")
                            .label(&hit.title)
                            .focusable(true)
                            .w_full()
                            .gap(2.0)
                            .px(10.0)
                            .py(8.0)
                            .radius(8.0)
                            .hover_fill(c.hover)
                            .on_press_tx(move |s: &mut AppState, tx| {
                                s.search_open = false;
                                s.open_session(id.clone(), tx);
                            })
                            .child(top)
                            .child(
                                text(&hit.snippet)
                                    .font(k.ty.small)
                                    .color(c.muted_fg)
                                    .truncate(),
                            ),
                    );
                }
            }
        } else if !s.archived_sessions.is_empty() {
            results = results.child(
                text("Archived chats")
                    .font(k.ty.small_medium)
                    .color(c.faint_fg)
                    .px(8.0)
                    .py(4.0),
            );
            for arc in &s.archived_sessions {
                let id_open = arc.id.clone();
                let id_unarc = arc.id.clone();
                results = results.child(
                    row()
                        .key(format!("arc-{}", arc.id))
                        .w_full()
                        .center_y()
                        .gap(8.0)
                        .px(8.0)
                        .py(6.0)
                        .radius(8.0)
                        .hover_fill(c.hover)
                        .child(
                            col()
                                .role("button")
                                .label(&arc.title)
                                .focusable(true)
                                .grow(1.0)
                                .min_w(0.0)
                                .gap(1.0)
                                .on_press_tx(move |s: &mut AppState, tx| {
                                    s.search_open = false;
                                    s.open_session(id_open.clone(), tx);
                                })
                                .child(
                                    text(&arc.title)
                                        .font(k.ty.ui)
                                        .color(c.fg)
                                        .truncate(),
                                )
                                .child(
                                    text(format_datetime(arc.started_at))
                                        .font(k.ty.small)
                                        .color(c.faint_fg),
                                ),
                        )
                        .child(
                            Button::new("Unarchive")
                                .variant(ButtonVariant::Ghost)
                                .control_size(ControlSize::Small)
                                .on_press(move |s: &mut AppState| {
                                    s.archived_sessions.retain(|x| x.id != id_unarc);
                                    s.send_cmd(BackendCmd::ArchiveSession {
                                        session: id_unarc.clone(),
                                        archived: false,
                                    });
                                })
                                .build(k),
                        ),
                );
            }
        } else {
            results = results.child(
                el().padding(10.0).child(
                    text("Type at least 2 characters to search chats and transcripts.")
                        .font(k.ty.text_small)
                        .color(c.muted_fg),
                ),
            );
        }

        let content = col()
            .w_full()
            .gap(10.0)
            .child(
                TextInput::new(&s.search_input)
                    .width(None)
                    .placeholder("Search chats and messages...")
                    .label("Search chats")
                    .on_edit(|s: &mut AppState| &mut s.search_input)
                    .on_change(|s: &mut AppState, _| s.trigger_search())
                    .on_submit(|s: &mut AppState, _| s.trigger_search())
                    .build(k)
                    .key("search-dialog-input"),
            )
            .child(results);

        Dialog::new("search-dialog", "Search chats")
            .open(true)
            .width(520.0)
            .fit()
            .child(content)
            .on_close(|s: &mut AppState| s.search_open = false)
            .build(k, layer);
    }

    // 2. Rename chat dialog
    if s.rename_target.is_some() {
        let body = TextInput::new(&s.rename_input)
            .width(None)
            .placeholder("Chat title")
            .label("Chat title")
            .on_edit(|s: &mut AppState| &mut s.rename_input)
            .on_submit(|s: &mut AppState, _| s.commit_rename())
            .build(k)
            .key("rename-dialog-input");

        let footer = row()
            .w_full()
            .justify_end()
            .gap(8.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.rename_target = None)
                    .build(k),
            )
            .child(
                Button::new("Save")
                    .variant(ButtonVariant::Submit)
                    .on_press(|s: &mut AppState| s.commit_rename())
                    .build(k),
            );

        Dialog::new("rename-dialog", "Rename chat")
            .open(true)
            .width(380.0)
            .fit()
            .child(body)
            .footer(footer)
            .on_close(|s: &mut AppState| s.rename_target = None)
            .build(k, layer);
    }

    // 3. Assign / create group dialog
    if let Some(ref sid) = s.group_picker_session {
        let current_gid = s
            .sessions
            .iter()
            .find(|r| &r.id == sid)
            .and_then(|r| r.group.as_ref().map(|g| g.id.clone()));

        let mut list = col().w_full().max_h(220.0).gap(4.0).scroll(ScrollSpec::default());
        for grp in &s.groups {
            let selected = current_gid.as_deref() == Some(grp.id.as_str());
            let sid_pick = sid.clone();
            let grp_clone = grp.clone();
            let swatch = c.group_color(&grp.color);
            list = list.child(
                row()
                    .key(format!("gp-{}", grp.id))
                    .role("button")
                    .label(&grp.name)
                    .focusable(true)
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .px(10.0)
                    .py(7.0)
                    .radius(7.0)
                    .fill(if selected {
                        c.primary_soft
                    } else {
                        rune::Color::TRANSPARENT
                    })
                    .hover_fill(c.hover)
                    .on_press(move |s: &mut AppState| {
                        let gid = grp_clone.id.clone();
                        if let Some(row) = s.sessions.iter_mut().find(|r| r.id == sid_pick) {
                            row.group = Some(grp_clone.clone());
                        }
                        s.group_picker_session = None;
                        s.send_cmd(BackendCmd::SetSessionGroup {
                            session: sid_pick.clone(),
                            group: Some(gid),
                        });
                    })
                    .child(el().size(9.0, 9.0).radius(4.5).fill(swatch))
                    .child(text(&grp.name).font(k.ty.ui).color(c.fg).grow(1.0).truncate())
                    .child(if selected {
                        icon(&icons::CHECK, 13.0).color(c.primary)
                    } else {
                        el().w(13.0)
                    }),
            );
        }

        let mut body = col().w_full().gap(10.0).child(list);

        if current_gid.is_some() {
            let sid_rem = sid.clone();
            body = body.child(
                Button::new("Remove from group")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        if let Some(row) = s.sessions.iter_mut().find(|r| r.id == sid_rem) {
                            row.group = None;
                        }
                        s.group_picker_session = None;
                        s.send_cmd(BackendCmd::SetSessionGroup {
                            session: sid_rem.clone(),
                            group: None,
                        });
                    })
                    .build(k),
            );
        }

        let sid_create = sid.clone();
        let sid_create_btn = sid.clone();
        body = body.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .pt(6.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], c.border)
                .child(
                    el().grow(1.0).min_w(0.0).child(
                        TextInput::new(&s.group_picker_input)
                            .width(None)
                            .placeholder("New group name...")
                            .label("New group name")
                            .on_edit(|s: &mut AppState| &mut s.group_picker_input)
                            .on_submit(move |s: &mut AppState, _| {
                                let name = s.group_picker_input.text.trim().to_owned();
                                if !name.is_empty() {
                                    s.group_picker_session = None;
                                    s.group_picker_input = TextEdit::default();
                                    s.send_cmd(BackendCmd::CreateGroup {
                                        name,
                                        assign_session: Some(sid_create.clone()),
                                    });
                                }
                            })
                            .build(k),
                    ),
                )
                .child(
                    Button::new("Create")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            let name = s.group_picker_input.text.trim().to_owned();
                            if !name.is_empty() {
                                s.group_picker_session = None;
                                s.group_picker_input = TextEdit::default();
                                s.send_cmd(BackendCmd::CreateGroup {
                                    name,
                                    assign_session: Some(sid_create_btn.clone()),
                                });
                            }
                        })
                        .build(k),
                ),
        );

        Dialog::new("group-picker-dialog", "Chat group")
            .open(true)
            .width(380.0)
            .fit()
            .child(body)
            .on_close(|s: &mut AppState| s.group_picker_session = None)
            .build(k, layer);
    }

    // 4. Group rename dialog
    if s.group_rename_id.is_some() {
        let body = TextInput::new(&s.group_rename_input)
            .width(None)
            .placeholder("Group name")
            .label("Group name")
            .on_edit(|s: &mut AppState| &mut s.group_rename_input)
            .on_submit(|s: &mut AppState, _| s.commit_group_rename())
            .build(k);

        let footer = row()
            .w_full()
            .justify_end()
            .gap(8.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.group_rename_id = None)
                    .build(k),
            )
            .child(
                Button::new("Save")
                    .variant(ButtonVariant::Submit)
                    .on_press(|s: &mut AppState| s.commit_group_rename())
                    .build(k),
            );

        Dialog::new("group-rename-dialog", "Rename group")
            .open(true)
            .width(360.0)
            .fit()
            .child(body)
            .footer(footer)
            .on_close(|s: &mut AppState| s.group_rename_id = None)
            .build(k, layer);
    }

    // 5. Model switch confirmation dialog
    if let Some(ref conf) = s.model_confirm {
        let body = text(&conf.message)
            .font(k.ty.body)
            .color(c.fg)
            .wrap();
        let footer = row()
            .w_full()
            .justify_end()
            .gap(8.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.model_confirm = None)
                    .build(k),
            )
            .child(
                Button::new("Switch model")
                    .variant(ButtonVariant::Submit)
                    .on_press(|s: &mut AppState| s.confirm_model_switch())
                    .build(k),
            );
        Dialog::new("model-confirm-dialog", "Switch model?")
            .open(true)
            .width(420.0)
            .fit()
            .child(body)
            .footer(footer)
            .on_close(|s: &mut AppState| s.model_confirm = None)
            .build(k, layer);
    }

    // 6. Preset editor dialog
    if let Some(ref preset) = s.settings.editing_preset {
        let filter = s.settings.preset_model_filter.text.trim().to_ascii_lowercase();
        let mut model_list = col().w_full().max_h(160.0).gap(2.0).scroll(ScrollSpec::default());
        if let Some(ref mc) = s.default_model {
            for prov in mc.providers.iter().flatten() {
                for m in &prov.models {
                    if !filter.is_empty()
                        && !m.to_ascii_lowercase().contains(&filter)
                        && !prov.label.to_ascii_lowercase().contains(&filter)
                    {
                        continue;
                    }
                    let active =
                        preset.pick.model == *m && preset.pick.provider == prov.provider;
                    let p = prov.provider.clone();
                    let mn = m.clone();
                    model_list = model_list.child(
                        row()
                            .role("button")
                            .label(m)
                            .focusable(true)
                            .w_full()
                            .center_y()
                            .justify_between()
                            .px(8.0)
                            .py(5.0)
                            .radius(6.0)
                            .fill(if active {
                                c.primary_soft
                            } else {
                                rune::Color::TRANSPARENT
                            })
                            .hover_fill(c.hover)
                            .on_press(move |s: &mut AppState| {
                                if let Some(ref mut ed) = s.settings.editing_preset {
                                    ed.pick.provider = p.clone();
                                    ed.pick.model = mn.clone();
                                }
                            })
                            .child(
                                text(short_model_name(m))
                                    .font(k.ty.text_small)
                                    .color(if active { c.primary } else { c.fg }),
                            )
                            .child(text(&prov.label).font(k.ty.small).color(c.faint_fg)),
                    );
                }
            }
        }

        let mut effort_row = row().w_full().flex_wrap().gap(6.0);
        for opt in ["", "low", "medium", "high"] {
            let active = preset.pick.effort == opt;
            let val = opt.to_owned();
            let lbl = if opt.is_empty() { "default" } else { opt };
            effort_row = effort_row.child(
                Button::new(lbl)
                    .variant(if active {
                        ButtonVariant::Submit
                    } else {
                        ButtonVariant::Neutral
                    })
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        if let Some(ref mut ed) = s.settings.editing_preset {
                            ed.pick.effort = val.clone();
                        }
                    })
                    .build(k),
            );
        }

        let body = col()
            .w_full()
            .gap(10.0)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .child(
                        el().w(68.0).child(
                            TextInput::new(&s.settings.preset_icon_input)
                                .width(None)
                                .placeholder("Icon")
                                .label("Preset icon")
                                .on_edit(|s: &mut AppState| &mut s.settings.preset_icon_input)
                                .build(k),
                        ),
                    )
                    .child(
                        el().grow(1.0).min_w(0.0).child(
                            TextInput::new(&s.settings.preset_name_input)
                                .width(None)
                                .placeholder("Preset name")
                                .label("Preset name")
                                .on_edit(|s: &mut AppState| &mut s.settings.preset_name_input)
                                .build(k),
                        ),
                    ),
            )
            .child(
                TextInput::new(&s.settings.preset_model_filter)
                    .width(None)
                    .placeholder("Filter models...")
                    .label("Filter preset models")
                    .on_edit(|s: &mut AppState| &mut s.settings.preset_model_filter)
                    .build(k),
            )
            .child(model_list)
            .child(text("Effort").font(k.ty.small_medium).color(c.muted_fg))
            .child(effort_row)
            .child(
                TextArea::new(&s.settings.preset_instructions_input)
                    .width(None)
                    .placeholder("Optional extra instructions for this preset...")
                    .label("Preset instructions")
                    .auto_grow(2, 4)
                    .on_edit(|s: &mut AppState| &mut s.settings.preset_instructions_input)
                    .build(k),
            );

        let footer = row()
            .w_full()
            .justify_end()
            .gap(8.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.settings.editing_preset = None)
                    .build(k),
            )
            .child(
                Button::new("Save preset")
                    .variant(ButtonVariant::Submit)
                    .on_press(|s: &mut AppState| s.save_editing_preset())
                    .build(k),
            );

        Dialog::new("preset-editor-dialog", "Model preset")
            .open(true)
            .width(480.0)
            .fit()
            .child(body)
            .footer(footer)
            .on_close(|s: &mut AppState| s.settings.editing_preset = None)
            .build(k, layer);
    }

    // 7. New secret dialog
    if s.settings.new_secret_open {
        let body = col()
            .w_full()
            .gap(10.0)
            .child(
                TextInput::new(&s.settings.new_secret_name)
                    .width(None)
                    .placeholder("SECRET_NAME")
                    .label("Secret name")
                    .on_edit(|s: &mut AppState| &mut s.settings.new_secret_name)
                    .build(k),
            )
            .child(
                TextInput::new(&s.settings.new_secret_note)
                    .width(None)
                    .placeholder("Optional note")
                    .label("Secret note")
                    .on_edit(|s: &mut AppState| &mut s.settings.new_secret_note)
                    .build(k),
            )
            .child(
                TextInput::new(&s.settings.new_secret_value)
                    .width(None)
                    .placeholder("Secret value")
                    .label("Secret value")
                    .secure()
                    .on_edit(|s: &mut AppState| &mut s.settings.new_secret_value)
                    .build(k),
            );

        let footer = row()
            .w_full()
            .justify_end()
            .gap(8.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.settings.new_secret_open = false)
                    .build(k),
            )
            .child(
                Button::new("Save secret")
                    .variant(ButtonVariant::Submit)
                    .on_press(|s: &mut AppState| {
                        let name = s.settings.new_secret_name.text.trim().to_owned();
                        let value = s.settings.new_secret_value.text.clone();
                        let note = s.settings.new_secret_note.text.trim().to_owned();
                        if name.is_empty() || value.is_empty() {
                            s.banner_error =
                                Some("Enter both a secret name and value.".to_owned());
                            return;
                        }
                        s.settings.new_secret_open = false;
                        s.settings.new_secret_name = TextEdit::default();
                        s.settings.new_secret_note = TextEdit::default();
                        s.settings.new_secret_value = TextEdit::default();
                        s.send_cmd(BackendCmd::SaveSecret { name, value, note });
                    })
                    .build(k),
            );

        Dialog::new("new-secret-dialog", "Add secret")
            .open(true)
            .width(420.0)
            .fit()
            .child(body)
            .footer(footer)
            .on_close(|s: &mut AppState| s.settings.new_secret_open = false)
            .build(k, layer);
    }

    // 8. Background process log viewer dialog
    if let Some((ref pid, ref output)) = s.process_log {
        let body = col()
            .w_full()
            .max_h(380.0)
            .padding(10.0)
            .radius(8.0)
            .fill(c.secondary)
            .scroll(ScrollSpec::default())
            .child(
                text(if output.is_empty() {
                    "(no output yet)"
                } else {
                    output.as_str()
                })
                .font(k.ty.mono)
                .color(c.fg)
                .wrap()
                .selectable(true),
            );

        let footer = row().w_full().justify_end().child(
            Button::new("Close")
                .variant(ButtonVariant::Neutral)
                .on_press(|s: &mut AppState| s.process_log = None)
                .build(k),
        );

        Dialog::new("process-log-dialog", format!("Process {pid}"))
            .open(true)
            .width(640.0)
            .fit()
            .child(body)
            .footer(footer)
            .on_close(|s: &mut AppState| s.process_log = None)
            .build(k, layer);
    }

    // 9. Fullscreen image lightbox
    if let Some(ref url) = s.lightbox_url
        && let Some(img) = s.fetched_images.get(url)
    {
        let backdrop = col()
            .key("image-lightbox")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .center()
            .padding(32.0)
            .fill(crate::theme::rgb(0x000000).alpha(0.84))
            .on_press(|s: &mut AppState| s.lightbox_url = None)
            .child(
                col()
                    .w_full()
                    .h_full()
                    .max_w(960.0)
                    .max_h(720.0)
                    .gap(8.0)
                    .child(
                        row().w_full().justify_end().child(
                            el().role("button")
                                .label("Close preview")
                                .size(32.0, 32.0)
                                .radius(16.0)
                                .center()
                                .fill(c.card)
                                .on_press(|s: &mut AppState| s.lightbox_url = None)
                                .child(icon(&icons::CLOSE, 14.0).color(c.fg)),
                        ),
                    )
                    .child(
                        el().grow(1.0)
                            .w_full()
                            .radius(12.0)
                            .clip_rounded(12.0)
                            .pixels_fit(img.pixels(), SurfaceFit::Fit),
                    ),
            );
        layer.push(backdrop);
    }
}
