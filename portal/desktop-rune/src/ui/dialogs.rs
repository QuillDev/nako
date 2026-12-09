use crate::backend::BackendCmd;
use crate::icons;
use crate::model::{
    AppUpdateState, ProviderInfo, SecretInfo, app_version, format_datetime, format_short_age,
    short_build_label,
};
use crate::state::{
    ActiveModal, AppState, ModelConfirmState, SearchRow, SearchSection, short_model_name,
};
use crate::theme::group_color;
use crate::ui::{is_phone, skeleton};
use rune::{Color, Cx, El, Key, ScrollSpec, Span, TextEdit, col, el, icon, row, text};
use rune_kit::search::Fold;
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Kit, Preview,
    SegmentedControl, TextArea, TextInput,
};

pub fn build_dialogs(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    match &s.modal {
        ActiveModal::None => {}

        // 1. Chat search (Ctrl/Cmd+K): chats by title, archived ones too, then message matches.
        ActiveModal::Search => search_dialog(s, k, cx, layer),

        // 2. Rename chat dialog
        ActiveModal::RenameChat { .. } => {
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
                        .on_press(|s: &mut AppState| s.close_modal())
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
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 3. Assign / create group dialog
        ActiveModal::GroupPicker { session_id } => {
            let sid = session_id.clone();
            let current_gid = s
                .sessions
                .iter()
                .find(|r| r.id == sid)
                .and_then(|r| r.group.as_ref().map(|g| g.id.clone()));

            let mut list = col()
                .w_full()
                .max_h(220.0)
                .gap(4.0)
                .scroll(ScrollSpec::default());
            for grp in &s.groups {
                let selected = current_gid.as_deref() == Some(grp.id.as_str());
                let sid_pick = sid.clone();
                let grp_clone = grp.clone();
                let swatch = group_color(&grp.color);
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
                            k.c.pressed
                        } else {
                            Color::TRANSPARENT
                        })
                        .hover_fill(if selected { k.c.pressed } else { k.c.hover })
                        .on_press(move |s: &mut AppState| {
                            let gid = grp_clone.id.clone();
                            if let Some(row) = s.sessions.iter_mut().find(|r| r.id == sid_pick) {
                                row.group = Some(grp_clone.clone());
                            }
                            s.close_modal();
                            s.send_cmd(BackendCmd::SetSessionGroup {
                                session: sid_pick.clone(),
                                group: Some(gid),
                            });
                        })
                        .child(el().size(9.0, 9.0).radius(4.5).fill(swatch))
                        .child(
                            text(&grp.name)
                                .font(k.ty.ui)
                                .color(k.c.text_base)
                                .grow(1.0)
                                .truncate(),
                        )
                        .child(if selected {
                            icon(&icons::CHECK, 13.0).color(k.c.icon_base)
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
                            s.close_modal();
                            s.send_cmd(BackendCmd::SetSessionGroup {
                                session: sid_rem.clone(),
                                group: None,
                            });
                        })
                        .build(k),
                );
            }

            let sid_create = sid.clone();
            let sid_create_btn = sid;
            body = body.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .pt(6.0)
                    .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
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
                                        s.close_modal();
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
                                    s.close_modal();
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
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 4. Group rename dialog
        ActiveModal::RenameGroup { .. } => {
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
                        .on_press(|s: &mut AppState| s.close_modal())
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
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 5. Model switch confirmation dialog
        ActiveModal::ModelConfirm(ModelConfirmState { message, .. }) => {
            let body = text(message)
                .font(k.ty.body)
                .color(k.c.text_base)
                .wrap();
            let footer = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .on_press(|s: &mut AppState| s.close_modal())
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
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 5a. New desktop dialog
        ActiveModal::CreateDesktop => {
            let can_submit = !s.settings.new_desktop_name.text.trim().is_empty();
            let mut field = col().w_full().gap(6.0).child(
                TextInput::new(&s.settings.new_desktop_name)
                    .width(None)
                    .large()
                    .placeholder("e.g. billing")
                    .label("Desktop name")
                    .invalid(s.settings.new_desktop_error.is_some())
                    .on_edit(|s: &mut AppState| &mut s.settings.new_desktop_name)
                    .on_change(|s: &mut AppState, _| s.settings.new_desktop_error = None)
                    .on_submit(|s: &mut AppState, _| s.submit_create_desktop())
                    .build(k)
                    .key("desktop-create-input"),
            );
            if let Some(ref err) = s.settings.new_desktop_error {
                field = field.child(text(err).font(k.ty.small).color(k.c.danger.fg).wrap());
            }
            let actions = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k)
                        .key("desktop-create-cancel"),
                )
                .child(
                    Button::new("Create")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Small)
                        .disabled(!can_submit)
                        .on_press(|s: &mut AppState| s.submit_create_desktop())
                        .build(k)
                        .key("desktop-create-submit"),
                );
            let body = col().w_full().gap(16.0).child(field).child(actions);
            Dialog::new("desktop-create-dialog", "New desktop")
                .open(true)
                .width(380.0)
                .fit()
                .body_padded(true)
                .child(body)
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 5b. Desktop delete confirmation dialog
        ActiveModal::ConfirmPurgeDesktop { name } => {
            let actions = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k)
                        .key("desktop-delete-cancel"),
                )
                .child(
                    Button::new("Delete")
                        .variant(ButtonVariant::Danger)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.confirm_purge_desktop())
                        .build(k)
                        .key("desktop-delete-confirm"),
                );
            Dialog::new("desktop-delete-dialog", format!("Delete {name}?"))
                .description("Its Chrome profile goes with it.")
                .open(true)
                .width(380.0)
                .fit()
                .body_padded(true)
                .child(actions)
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 6. Preset editor dialog
        ActiveModal::EditPreset(preset) => {
            let filter = s
                .settings
                .preset_model_filter
                .text
                .trim()
                .to_ascii_lowercase();
            let mut model_list = col()
                .w_full()
                .max_h(160.0)
                .gap(2.0)
                .scroll(ScrollSpec::default());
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
                        let mut r = row()
                            .role("button")
                            .label(m)
                            .focusable(true)
                            .w_full()
                            .center_y()
                            .gap(6.0)
                            .px(8.0)
                            .py(5.0)
                            .radius(6.0)
                            .fill(if active {
                                k.c.pressed
                            } else {
                                Color::TRANSPARENT
                            })
                            .hover_fill(if active { k.c.pressed } else { k.c.hover })
                            .on_press(move |s: &mut AppState| {
                                if let ActiveModal::EditPreset(ref mut ed) = s.modal {
                                    ed.pick.provider = p.clone();
                                    ed.pick.model = mn.clone();
                                }
                            });
                        if let Some(mark) = icons::provider_mark(s, &prov.provider, 13.0, k) {
                            r = r.child(mark);
                        }
                        r = r
                            .child(
                                text(short_model_name(m))
                                    .font(k.ty.text_small)
                                    .color(k.c.text_base)
                                    .grow(1.0)
                                    .truncate(),
                            )
                            .child(text(&prov.label).font(k.ty.small).color(k.c.text_faint))
                            .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base)));
                        model_list = model_list.child(r);
                    }
                }
            }

            let effort_opts = ["", "low", "medium", "high"];
            let effort_labels = ["default", "low", "medium", "high"];
            let effort_idx = effort_opts.iter().position(|&o| o == preset.pick.effort);
            let effort_seg = SegmentedControl::new(&effort_labels, effort_idx)
                .label("Effort")
                .fit()
                .on_pick(move |s: &mut AppState, i, _| {
                    if let ActiveModal::EditPreset(ref mut ed) = s.modal
                        && let Some(&val) = effort_opts.get(i)
                    {
                        ed.pick.effort = val.to_owned();
                    }
                })
                .build(k);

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
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .justify_between()
                        .child(text("Effort").font(k.ty.small_medium).color(k.c.text_muted))
                        .child(effort_seg),
                )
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
                        .on_press(|s: &mut AppState| s.close_modal())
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
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 7. Provider detail dialog (matching portal/web ProvidersSettings dialogs)
        ActiveModal::ProviderDetail { slug, replacing } => {
            if let Some(prov) = s
                .settings
                .providers
                .as_ref()
                .and_then(|list| list.iter().find(|p| p.slug == *slug))
            {
                build_provider_detail_dialog(s, prov, *replacing, k, layer);
            }
        }

        // 8. Add provider picker dialog
        ActiveModal::AddProvider => {
            build_add_provider_dialog(s, k, layer);
        }

        // 9. Secret detail dialog (matching portal/web SecretPanel)
        ActiveModal::SecretDetail { name, replacing } => {
            if let Some(sec) = s
                .settings
                .secrets
                .as_ref()
                .and_then(|list| list.iter().find(|x| x.name == *name))
            {
                build_secret_detail_dialog(s, sec, *replacing, k, layer);
            }
        }

        // 10. New secret dialog
        ActiveModal::NewSecret => {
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
                        .placeholder("What it's for")
                        .label("Secret note")
                        .on_edit(|s: &mut AppState| &mut s.settings.new_secret_note)
                        .build(k),
                )
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .child(
                            el().grow(1.0).min_w(0.0).child(
                                TextInput::new(&s.settings.new_secret_value)
                                    .width(None)
                                    .placeholder("Paste the value")
                                    .label("Secret value")
                                    .secure()
                                    .revealed(s.settings.new_secret_revealed)
                                    .on_edit(|s: &mut AppState| &mut s.settings.new_secret_value)
                                    .build(k),
                            ),
                        )
                        .child(
                            IconButton::new(if s.settings.new_secret_revealed {
                                &icons::EYE_OFF
                            } else {
                                &icons::EYE
                            })
                            .variant(IconButtonVariant::Ghost)
                            .label("Toggle visibility")
                            .on_press(|s: &mut AppState| {
                                s.settings.new_secret_revealed = !s.settings.new_secret_revealed;
                            })
                            .build(k),
                        ),
                );

            let footer = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .on_press(|s: &mut AppState| s.close_modal())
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
                            s.close_modal();
                            s.settings.new_secret_name = TextEdit::default();
                            s.settings.new_secret_note = TextEdit::default();
                            s.settings.new_secret_value = TextEdit::default();
                            if s.demo_mode {
                                let now = chrono::Utc::now().timestamp() as f64;
                                s.settings
                                    .secrets
                                    .get_or_insert_with(Vec::new)
                                    .push(SecretInfo {
                                        name,
                                        note,
                                        origin: "you".into(),
                                        created_at: now,
                                        updated_at: now,
                                    });
                            } else {
                                s.send_cmd(BackendCmd::SaveSecret { name, value, note });
                            }
                        })
                        .build(k),
                );

            Dialog::new("new-secret-dialog", "Add secret")
                .open(true)
                .width(420.0)
                .fit()
                .child(body)
                .footer(footer)
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 11. Background process log viewer dialog
        ActiveModal::ProcessLog { pid, output } => {
            let body = col()
                .w_full()
                .max_h(380.0)
                .padding(10.0)
                .radius(8.0)
                .fill(k.c.layer_02)
                .scroll(ScrollSpec::default())
                .child(
                    text(if output.is_empty() {
                        "(no output yet)"
                    } else {
                        output.as_str()
                    })
                    .font(k.ty.mono)
                    .color(k.c.text_base)
                    .wrap()
                    .selectable(true),
                );

            let footer = row().w_full().justify_end().child(
                Button::new("Close")
                    .variant(ButtonVariant::Neutral)
                    .on_press(|s: &mut AppState| s.close_modal())
                    .build(k),
            );

            Dialog::new("process-log-dialog", format!("Process {pid}"))
                .open(true)
                .width(640.0)
                .fit()
                .child(body)
                .footer(footer)
                .on_close(|s: &mut AppState| s.close_modal())
                .build(k, layer);
        }

        // 12. Fullscreen image lightbox using native rune-kit Preview + ImageZoom
        ActiveModal::Lightbox { url } => {
            if let Some(img) = s.fetched_images.get(url) {
                let nat = img
                    .size()
                    .map(|[w, h]| [w as f32, h as f32])
                    .unwrap_or([800.0, 600.0]);
                let win = cx.window_size();
                let preview = Preview::new(
                    |s: &mut AppState| &mut s.image_zoom,
                    nat,
                    el().pixels(img.pixels()),
                )
                .on_close(|s: &mut AppState, _| s.close_modal())
                .build(&s.image_zoom, k, [win.0, win.1], cx.is_reduced_motion())
                .key("image-lightbox");
                layer.push(preview);
            }
        }

        ActiveModal::UpdateReady => {
            let mut rows: Vec<(&'static str, String, String)> = Vec::new();
            let mut server_changes: Option<&[String]> = None;
            if s.server_update_ready()
                && let Some(ref rel) = s.server_release
                && let Some(ref latest) = rel.latest
            {
                let from = rel
                    .installed
                    .as_deref()
                    .map(short_build_label)
                    .unwrap_or_default();
                let to = short_build_label(latest);
                rows.push(("Nako", from, to));
                if let Some(ref changes) = rel.changes
                    && !changes.is_empty()
                {
                    server_changes = Some(changes.as_slice());
                }
            }
            let mut app_notes: Option<&str> = None;
            if let AppUpdateState::Ready {
                ref version,
                ref notes,
                ..
            } = s.app_update
            {
                rows.push((
                    "App",
                    short_build_label(app_version()),
                    short_build_label(version),
                ));
                if let Some(note) = notes
                    && !note.trim().is_empty()
                {
                    app_notes = Some(note.trim());
                }
            }

            if !rows.is_empty() {
                let restarts = if rows.len() > 1 {
                    "Nako and the app restart when they're done."
                } else if rows[0].0 == "App" {
                    "The app restarts when it's done."
                } else {
                    "Nako restarts when it's done."
                };

                let mut row_list = col().w_full().gap(6.0);
                for (name, from, to) in &rows {
                    let version_text = if from.is_empty() {
                        to.clone()
                    } else {
                        format!("{from} → {to}")
                    };
                    row_list = row_list.child(
                        row()
                            .w_full()
                            .center_y()
                            .gap(12.0)
                            .px(12.0)
                            .py(10.0)
                            .radius(12.0)
                            .border(1.0, k.c.border_base)
                            .child(
                                text(*name)
                                    .font(k.ty.ui_medium)
                                    .color(k.c.text_base)
                                    .grow(1.0),
                            )
                            .child(
                                text(version_text)
                                    .font(k.ty.small)
                                    .color(k.c.text_muted),
                            ),
                    );
                }

                let mut body = col().w_full().gap(10.0).child(row_list);

                if let Some(changes) = server_changes {
                    let mut list = col().w_full().gap(4.0);
                    for change in changes {
                        list = list.child(
                            text(format!("• {change}"))
                                .font(k.ty.small)
                                .color(k.c.text_muted)
                                .wrap(),
                        );
                    }
                    body = body.child(
                        col()
                            .w_full()
                            .gap(4.0)
                            .child(
                                text("What's new")
                                    .font(k.ty.small_medium)
                                    .color(k.c.text_base),
                            )
                            .child(list.max_h(224.0).scroll(ScrollSpec::default())),
                    );
                }

                if let Some(note) = app_notes {
                    let heading = if server_changes.is_some() {
                        "App release notes"
                    } else {
                        "What's new"
                    };
                    body = body.child(
                        col()
                            .w_full()
                            .gap(4.0)
                            .child(
                                text(heading)
                                    .font(k.ty.small_medium)
                                    .color(k.c.text_base),
                            )
                            .child(
                                text(note)
                                    .font(k.ty.small)
                                    .color(k.c.text_muted)
                                    .wrap(),
                            ),
                    );
                }

                if let Some(err) = s.server_release_error_text() {
                    body = body.child(
                        text(format!("Last try: {err}"))
                            .font(k.ty.small)
                            .color(k.c.danger.fg)
                            .wrap(),
                    );
                }

                let footer = row()
                    .w_full()
                    .gap(8.0)
                    .child(el().grow(1.0))
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut AppState| s.close_modal())
                            .build(k),
                    )
                    .child(
                        Button::new("Update")
                            .variant(ButtonVariant::Submit)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut AppState| s.install_pending_updates())
                            .build(k),
                    );
                Dialog::new("app-update-dialog", "Updates ready")
                    .description(restarts)
                    .open(true)
                    .width(420.0)
                    .fit()
                    .body_padded(true)
                    .child(body)
                    .footer(footer)
                    .on_close(|s: &mut AppState| s.close_modal())
                    .build(k, layer);
            }
        }
    }
}

fn build_provider_detail_dialog(
    s: &AppState,
    prov: &ProviderInfo,
    replacing: bool,
    k: &Kit,
    layer: &mut Vec<El>,
) {
    let mut body = col().w_full().gap(12.0);
    let mut footer_row = row().w_full().center_y().gap(8.0);

    // Header badge with real ProviderMark
    let mut hdr = row().center_y().gap(10.0);
    if let Some(mark) = icons::provider_mark(s, &prov.slug, 20.0, k) {
        hdr = hdr.child(mark);
    }
    hdr = hdr.child(
        text(&prov.description)
            .font(k.ty.text_small)
            .color(k.c.text_muted)
            .wrap(),
    );
    body = body.child(hdr);

    if let Some(ref accounts) = prov.accounts {
        let mut alist = col().w_full().gap(4.0);
        if accounts.is_empty() {
            alist = alist.child(
                text("No accounts yet.")
                    .font(k.ty.text_small)
                    .color(k.c.text_muted),
            );
        } else {
            for acct in accounts {
                let slug_a = prov.slug.clone();
                let aid = acct.id.clone();
                let title = if acct.email.is_empty() {
                    acct.label.as_str()
                } else {
                    acct.email.as_str()
                };
                let mut detail_parts = Vec::new();
                if !acct.email.is_empty() && acct.label != acct.email && !acct.label.is_empty() {
                    detail_parts.push(acct.label.as_str());
                }
                if !acct.plan.is_empty() {
                    detail_parts.push(acct.plan.as_str());
                }
                detail_parts.push(if acct.signed_in {
                    "signed in"
                } else {
                    "signed out"
                });

                let mut arow = row()
                    .w_full()
                    .center_y()
                    .gap(10.0)
                    .py(6.0)
                    .child(
                        el().size(8.0, 8.0)
                            .radius(4.0)
                            .fill(if acct.signed_in {
                                k.c.bg_accent
                            } else {
                                Color::TRANSPARENT
                            })
                            .border(
                                if acct.signed_in { 0.0 } else { 1.5 },
                                k.c.icon_muted,
                            ),
                    )
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(1.0)
                            .child(text(title).font(k.ty.ui).color(k.c.text_base).truncate())
                            .child(
                                text(detail_parts.join(" · "))
                                    .font(k.ty.small)
                                    .color(k.c.text_muted)
                                    .truncate(),
                            ),
                    );
                if acct.removable.unwrap_or(true) {
                    arow = arow.child(
                        IconButton::new(&icons::TRASH)
                            .variant(IconButtonVariant::Ghost)
                            .label(format!("Remove {title}"))
                            .on_press(move |s: &mut AppState| {
                                s.send_cmd(BackendCmd::RemoveProviderAccount {
                                    slug: slug_a.clone(),
                                    account: aid.clone(),
                                });
                            })
                            .build(k),
                    );
                }
                alist = alist.child(arow);
            }
        }
        body = body.child(alist);

        let url = format!("{}/#/settings/providers", s.origin_str());
        footer_row = footer_row.justify_end().child(
            Button::new("Add an account in browser")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .leading(icon(&icons::EXTERNAL, 13.0).color(k.c.icon_base))
                .on_press_tx(move |_: &mut AppState, tx| {
                    let _ = tx.open_url(&url);
                })
                .build(k),
        );
    } else if prov.kind == "key" {
        let slug_save = prov.slug.clone();
        let slug_save_btn = prov.slug.clone();
        let slug_rem = prov.slug.clone();
        let slug_rep = prov.slug.clone();

        if !prov.connected || replacing {
            body = body
                .child(
                    text(if prov.slug == "elevenlabs" {
                        "Paste your API key. It's saved to the profile you're using."
                    } else {
                        "Paste your API key. It's shared by every profile."
                    })
                    .font(k.ty.text_small)
                    .color(k.c.text_muted)
                    .wrap(),
                )
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .child(
                            el().grow(1.0).min_w(0.0).child(
                                TextInput::new(&s.settings.provider_key_input)
                                    .width(None)
                                    .placeholder(format!("Paste {}", prov.env_var))
                                    .label(format!("API key for {}", prov.label))
                                    .secure()
                                    .revealed(s.settings.provider_key_revealed)
                                    .on_edit(|s: &mut AppState| &mut s.settings.provider_key_input)
                                    .on_submit(move |s: &mut AppState, _| {
                                        let val =
                                            s.settings.provider_key_input.text.trim().to_owned();
                                        if !val.is_empty() {
                                            s.close_modal();
                                            s.send_cmd(BackendCmd::SetProviderKey {
                                                slug: slug_save.clone(),
                                                value: val,
                                            });
                                        }
                                    })
                                    .build(k),
                            ),
                        )
                        .child(
                            IconButton::new(if s.settings.provider_key_revealed {
                                &icons::EYE_OFF
                            } else {
                                &icons::EYE
                            })
                            .variant(IconButtonVariant::Ghost)
                            .label("Toggle visibility")
                            .on_press(|s: &mut AppState| {
                                s.settings.provider_key_revealed =
                                    !s.settings.provider_key_revealed;
                            })
                            .build(k),
                        ),
                );
            if !prov.signup_url.is_empty() {
                let signup = prov.signup_url.clone();
                body = body.child(
                    row().child(
                        Button::new(format!(
                            "Get one at {}",
                            prov.signup_url
                                .trim_start_matches("https://")
                                .trim_end_matches('/')
                        ))
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |_: &mut AppState, tx| {
                            let _ = tx.open_url(&signup);
                        })
                        .build(k),
                    ),
                );
            }
            footer_row = footer_row
                .justify_end()
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k),
                )
                .child(
                    Button::new("Save key")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            let val = s.settings.provider_key_input.text.trim().to_owned();
                            if !val.is_empty() {
                                s.close_modal();
                                s.send_cmd(BackendCmd::SetProviderKey {
                                    slug: slug_save_btn.clone(),
                                    value: val,
                                });
                            }
                        })
                        .build(k),
                );
        } else {
            body = body.child(
                text(if prov.slug == "elevenlabs" {
                    "An API key is saved for this profile."
                } else {
                    "An API key is saved and shared by every profile."
                })
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap(),
            );
            footer_row = footer_row
                .child(
                    Button::new("Remove")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.close_modal();
                            s.send_cmd(BackendCmd::RemoveProviderKey {
                                slug: slug_rem.clone(),
                            });
                        })
                        .build(k),
                )
                .child(el().grow(1.0))
                .child(
                    Button::new("Replace key")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.settings.provider_key_input = TextEdit::default();
                            s.modal = ActiveModal::ProviderDetail {
                                slug: slug_rep.clone(),
                                replacing: true,
                            };
                        })
                        .build(k),
                );
        }
    } else {
        let url = format!("{}/#/settings/providers", s.origin_str());
        body = body.child(
            text("Manage account sign-in for this provider in your browser.")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap(),
        );
        footer_row = footer_row.justify_end().child(
            Button::new("Open in browser")
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .leading(icon(&icons::EXTERNAL, 13.0).color(k.c.submit_icon))
                .on_press_tx(move |_: &mut AppState, tx| {
                    let _ = tx.open_url(&url);
                })
                .build(k),
        );
    }

    Dialog::new("provider-detail-dialog", &prov.label)
        .open(true)
        .width(440.0)
        .fit()
        .child(body)
        .footer(footer_row)
        .on_close(|s: &mut AppState| s.close_modal())
        .build(k, layer);
}

fn build_add_provider_dialog(s: &AppState, k: &Kit, layer: &mut Vec<El>) {
    let q = s
        .settings
        .add_provider_filter
        .text
        .trim()
        .to_ascii_lowercase();
    let mut list = col()
        .w_full()
        .max_h(320.0)
        .gap(2.0)
        .scroll(ScrollSpec::default());

    if let Some(ref providers) = s.settings.providers {
        let matching: Vec<_> = providers
            .iter()
            .filter(|p| {
                q.is_empty()
                    || p.label.to_ascii_lowercase().contains(&q)
                    || p.slug.to_ascii_lowercase().contains(&q)
                    || p.description.to_ascii_lowercase().contains(&q)
            })
            .collect();

        for prov in matching {
            let slug = prov.slug.clone();
            let mut item = row()
                .key(format!("add-prov-{}", prov.slug))
                .role("button")
                .label(&prov.label)
                .focusable(true)
                .w_full()
                .center_y()
                .gap(10.0)
                .px(8.0)
                .py(8.0)
                .radius(6.0)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| s.open_provider_detail(slug.clone()));
            if let Some(mark) = icons::provider_mark(s, &prov.slug, 18.0, k) {
                item = item.child(mark);
            }
            item = item.child(
                text(&prov.label)
                    .font(k.ty.ui)
                    .color(k.c.text_base)
                    .grow(1.0)
                    .truncate(),
            );
            if prov.connected {
                item = item.child(icon(&icons::CHECK, 15.0).color(k.c.icon_accent));
            }
            item = item.child(icon(&icons::CHEVRON_RIGHT, 14.0).color(k.c.icon_muted));
            list = list.child(item);
        }
    }

    let body = col()
        .w_full()
        .gap(10.0)
        .child(
            TextInput::new(&s.settings.add_provider_filter)
                .width(None)
                .placeholder("Search providers")
                .label("Search providers")
                .on_edit(|s: &mut AppState| &mut s.settings.add_provider_filter)
                .build(k),
        )
        .child(list);

    Dialog::new("add-provider-dialog", "Add a provider")
        .open(true)
        .width(440.0)
        .fit()
        .child(body)
        .on_close(|s: &mut AppState| s.close_modal())
        .build(k, layer);
}

fn build_secret_detail_dialog(
    s: &AppState,
    sec: &SecretInfo,
    replacing: bool,
    k: &Kit,
    layer: &mut Vec<El>,
) {
    let revealed = s.revealed_secrets.get(&sec.name);
    let n_rev = sec.name.clone();
    let n_copy = sec.name.clone();
    let n_del = sec.name.clone();
    let n_rep = sec.name.clone();
    let n_save = sec.name.clone();
    let note_save = sec.note.clone();

    let mut body = col().w_full().gap(10.0);

    if replacing {
        body = body.child(
            row()
                .w_full()
                .center_y()
                .gap(6.0)
                .child(
                    el().grow(1.0).min_w(0.0).child(
                        TextInput::new(&s.settings.secret_replace_input)
                            .width(None)
                            .placeholder("Paste new value")
                            .label(format!("New value for {}", sec.name))
                            .secure()
                            .revealed(s.settings.secret_replace_revealed)
                            .on_edit(|s: &mut AppState| &mut s.settings.secret_replace_input)
                            .build(k),
                    ),
                )
                .child(
                    IconButton::new(if s.settings.secret_replace_revealed {
                        &icons::EYE_OFF
                    } else {
                        &icons::EYE
                    })
                    .variant(IconButtonVariant::Ghost)
                    .label("Toggle visibility")
                    .on_press(|s: &mut AppState| {
                        s.settings.secret_replace_revealed = !s.settings.secret_replace_revealed;
                    })
                    .build(k),
                ),
        );
    } else {
        body = body.child(
            row()
                .w_full()
                .center_y()
                .gap(6.0)
                .px(12.0)
                .py(8.0)
                .radius(14.0)
                .fill(k.c.layer_02)
                .border(1.0, k.c.border_base)
                .child(
                    text(
                        revealed
                            .map(String::as_str)
                            .unwrap_or("••••••••••••••••"),
                    )
                    .font(k.ty.mono)
                    .color(if revealed.is_some() {
                        k.c.text_base
                    } else {
                        k.c.text_muted
                    })
                    .grow(1.0)
                    .wrap()
                    .selectable(revealed.is_some()),
                )
                .child(
                    IconButton::new(if revealed.is_some() {
                        &icons::EYE_OFF
                    } else {
                        &icons::EYE
                    })
                    .variant(IconButtonVariant::Ghost)
                    .label(if revealed.is_some() { "Hide" } else { "Show" })
                    .on_press(move |s: &mut AppState| {
                        if s.revealed_secrets.remove(&n_rev).is_none() {
                            if s.demo_mode {
                                s.revealed_secrets
                                    .insert(n_rev.clone(), "demo-secret-1234".into());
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
                        .label(format!("Copy {}", sec.name))
                        .on_press(move |s: &mut AppState| {
                            if s.demo_mode {
                                s.settings.notice = Some(format!("Copied {}", n_copy));
                            } else {
                                s.send_cmd(BackendCmd::RevealSecret {
                                    name: n_copy.clone(),
                                    copy: true,
                                });
                            }
                        })
                        .build(k),
                ),
        );
    }

    if !sec.note.is_empty() {
        body = body.child(
            text(&sec.note)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .wrap(),
        );
    }
    body = body.child(
        text(format!("Updated {}", format_datetime(sec.updated_at)))
            .font(k.ty.small)
            .color(k.c.text_muted),
    );

    let mut footer = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(
            Button::new("Delete")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .leading(icon(&icons::TRASH, 13.0).color(k.c.danger.fg))
                .on_press(move |s: &mut AppState| {
                    if let Some(ref mut list) = s.settings.secrets {
                        list.retain(|x| x.name != n_del);
                    }
                    s.revealed_secrets.remove(&n_del);
                    s.close_modal();
                    if !s.demo_mode {
                        s.send_cmd(BackendCmd::RemoveSecret {
                            name: n_del.clone(),
                        });
                    }
                })
                .build(k),
        )
        .child(el().grow(1.0));

    if replacing {
        let name_cancel = sec.name.clone();
        footer = footer
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.modal = ActiveModal::SecretDetail {
                            name: name_cancel.clone(),
                            replacing: false,
                        };
                    })
                    .build(k),
            )
            .child(
                Button::new("Save")
                    .variant(ButtonVariant::Submit)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        let val = s.settings.secret_replace_input.text.clone();
                        if !val.is_empty() {
                            s.settings.secret_replace_input = TextEdit::default();
                            s.modal = ActiveModal::SecretDetail {
                                name: n_save.clone(),
                                replacing: false,
                            };
                            if !s.demo_mode {
                                s.send_cmd(BackendCmd::SaveSecret {
                                    name: n_save.clone(),
                                    value: val,
                                    note: note_save.clone(),
                                });
                            }
                        }
                    })
                    .build(k),
            );
    } else {
        footer = footer.child(
            Button::new("Replace value")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.settings.secret_replace_input = TextEdit::default();
                    s.modal = ActiveModal::SecretDetail {
                        name: n_rep.clone(),
                        replacing: true,
                    };
                })
                .build(k),
        );
    }

    Dialog::new("secret-detail-dialog", &sec.name)
        .open(true)
        .width(440.0)
        .fit()
        .child(body)
        .footer(footer)
        .on_close(|s: &mut AppState| s.close_modal())
        .build(k, layer);
}

/// The words of `query` found in `snippet`, drawn brighter.
fn match_spans(snippet: &str, query: &str, k: &Kit) -> Vec<Span> {
    let fold = Fold::default();
    let mut ranges: Vec<_> = query
        .split_whitespace()
        .flat_map(|word| fold.find(snippet, word))
        .collect();
    ranges.sort_by_key(|r| r.start);
    let mut end = 0;
    ranges
        .into_iter()
        .filter(|r| {
            let fresh = r.start >= end;
            if fresh {
                end = r.end;
            }
            fresh
        })
        .map(|r| Span::new(r.start, r.end).color(k.c.text_base).weight(500.0))
        .collect()
}

fn search_row(row: &SearchRow, selected: bool, query: &str, k: &Kit) -> El {
    let glyph = if row.archived {
        &icons::ARCHIVE
    } else if row.notifications {
        &icons::BELL
    } else {
        &icons::MESSAGE_SQUARE
    };
    let title = if row.title.trim().is_empty() {
        "New chat"
    } else {
        row.title.as_str()
    };
    let mut body = col().grow(1.0).min_w(0.0).gap(1.0).child(
        text(title)
            .font(k.ty.ui_medium)
            .color(if row.archived {
                k.c.text_muted
            } else {
                k.c.text_base
            })
            .truncate(),
    );
    if let Some(snippet) = &row.snippet {
        body = body.child(
            text(snippet)
                .font(k.ty.small.lh(k.text_size(16.0)))
                .color(k.c.text_muted)
                .spans(match_spans(snippet, query, k))
                .truncate(),
        );
    }
    let picked = row.clone();
    rune::row()
        .key(format!("sr-{}", row.id))
        .role("button")
        .label(title)
        .w_full()
        .items_start()
        .gap(10.0)
        .px(10.0)
        .py(7.0)
        .radius(6.0)
        .fill(if selected {
            k.c.hover
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(k.c.hover)
        .on_press_tx(move |s: &mut AppState, tx| s.open_search_row(&picked, tx))
        .child(
            icon(glyph, 14.0)
                .color(if row.archived {
                    k.c.icon_faint
                } else {
                    k.c.icon_muted
                })
                .mt(2.0),
        )
        .child(body)
        .child(
            text(format_short_age(row.at))
                .font(k.ty.small)
                .color(k.c.text_faint)
                .mt(2.0),
        )
}

fn search_dialog(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let phone = is_phone(cx);
    let query = s.search_input.text.trim();
    let rows = s.search_rows();

    let mut results = col()
        .key("search-results")
        .w_full()
        .padding(4.0)
        .scroll(ScrollSpec::default());
    results = if phone {
        results.grow(1.0).min_h(0.0)
    } else {
        results.max_h(420.0)
    };
    if rows.is_empty() {
        results = results.child(if s.search_loading {
            skeleton::list_rows(3, true, k)
        } else {
            el().w_full().py(22.0).center().child(
                text(if s.sessions.is_empty() && query.is_empty() {
                    "no chats yet"
                } else {
                    "no chats match"
                })
                .font(k.ty.ui)
                .color(k.c.text_muted),
            )
        });
    }
    let mut section = None;
    for (i, row) in rows.iter().enumerate() {
        if section != Some(row.section) {
            section = Some(row.section);
            results = results.child(
                text(match row.section {
                    SearchSection::Chats => "chats",
                    SearchSection::Archived => "archived",
                    SearchSection::Messages => "messages",
                })
                .font(k.ty.small)
                .color(k.c.text_faint)
                .px(10.0)
                .pt(8.0)
                .pb(4.0),
            );
        }
        results = results.child(search_row(row, i == s.search_sel, query, k));
    }

    let mut input = TextInput::new(&s.search_input)
        .width(None)
        .height(44.0)
        .plain()
        .leading_icon(&icons::SEARCH)
        .placeholder("Find")
        .label("Search chats")
        .on_edit(|s: &mut AppState| &mut s.search_input)
        .on_change(|s: &mut AppState, _| s.trigger_search())
        .on_key(|s: &mut AppState, ev, tx| match ev.key {
            Key::Down => {
                s.step_search(1, tx);
                true
            }
            Key::Up => {
                s.step_search(-1, tx);
                true
            }
            _ => false,
        })
        .on_submit(|s: &mut AppState, tx| {
            if let Some(row) = s.search_rows().get(s.search_sel).cloned() {
                s.open_search_row(&row, tx);
            }
        });
    if phone {
        input = input.trailing(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::Ghost)
                .label("Close search")
                .on_press(|s: &mut AppState| s.close_modal())
                .build(k),
        );
    }
    let bar = el()
        .w_full()
        .px(6.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(input.build(k).key("search-dialog-input"));

    let safe = cx.safe_area();
    let panel = col()
        .w_full()
        .fill(k.c.layer_01)
        .child(rune_kit::headless::Dialog::focus_shield())
        .child(bar)
        .child(results);
    let (panel, frame) = if phone {
        (panel.h_full().pt(safe[0]).pb(safe[2]), col().items_center())
    } else {
        (
            k.elevate(
                panel
                    .max_w(520.0)
                    .shrink()
                    .min_h(0.0)
                    .radius(12.0)
                    .token_motion(k.motion.overlay),
                &k.elevation.overlay,
            ),
            col()
                .padding(16.0)
                .pt((cx.window_size().1 * 0.14).max(16.0))
                .items_center(),
        )
    };
    rune_kit::headless::Dialog::new("search-dialog")
        .open(true)
        .label("Search chats")
        .scrim(el().fill(k.c.scrim).token_motion(k.motion.overlay))
        .layer_box(frame)
        .content(panel)
        .on_close(|s: &mut AppState| s.close_modal())
        .build(layer);
}
