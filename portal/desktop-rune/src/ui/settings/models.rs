use super::{section_heading, setting_row};
use crate::backend::BackendCmd;
use crate::dictation::{dictation_model_label, dictation_status_text};
use crate::icons;
use crate::model::{DictationState, DictationUpdate, ModelSelection};
use crate::state::{ActivePopover, AppState, short_model_name};
use rune::{Color, El, ScrollSpec, TextEdit, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Kit, Placement, Popover, SegmentedControl, Switch,
    TextInput,
};

pub fn view(s: &AppState, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut out = col().w_full().gap(6.0);

    // 1. Reply signoff
    out = out.child(setting_row(
        "Reply signoff",
        k,
        Switch::new(s.settings.signoff_on)
            .label("Reply signoff")
            .hide_label()
            .on_toggle(|s: &mut AppState| {
                let on = !s.settings.signoff_on;
                s.settings.signoff_on = on;
                if !s.demo_mode {
                    s.send_cmd(BackendCmd::SetSignoff { on });
                }
            })
            .build(k),
    ));

    // 2. Active profile (when multiple profiles exist)
    if let Some(ref profiles) = s.settings.profiles
        && profiles.profiles.len() > 1
    {
        let labels = profiles.profiles.clone();
        let active_idx = labels.iter().position(|p| *p == profiles.profile);
        let names = labels.clone();
        let seg = SegmentedControl::new(&labels, active_idx)
            .label("Profile")
            .fit()
            .on_pick(move |s: &mut AppState, idx, _| {
                if let Some(pname) = names.get(idx) {
                    if let Some(ref mut pr) = s.settings.profiles {
                        pr.profile = pname.clone();
                    }
                    if !s.demo_mode {
                        s.send_cmd(BackendCmd::SetProfile {
                            profile: pname.clone(),
                        });
                    }
                }
            })
            .build(k);
        out = out.child(setting_row("Profile", k, seg));
    }

    // 3. Default model picker (with real provider mark)
    let def_provider = s
        .default_model
        .as_ref()
        .map(|m| m.provider.as_str())
        .unwrap_or("");
    let def_label = s
        .default_model
        .as_ref()
        .map(|m| {
            if m.model.is_empty() {
                "automatic".to_owned()
            } else {
                short_model_name(&m.model)
            }
        })
        .unwrap_or_else(|| "Loading...".to_owned());

    let def_open = matches!(s.popover, ActivePopover::DefaultModelPicker);
    let mut def_trigger = row()
        .key("default-model-trigger")
        .role("button")
        .label("Choose default model")
        .focusable(true)
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(5.0)
        .radius(6.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_base)
        .hover_fill(k.c.hover)
        .on_press(|s: &mut AppState| {
            let next = !matches!(s.popover, ActivePopover::DefaultModelPicker);
            s.close_popovers();
            if next {
                s.popover = ActivePopover::DefaultModelPicker;
            }
        });
    if let Some(mark) = icons::provider_mark(s, def_provider, 14.0, k) {
        def_trigger = def_trigger.child(mark);
    }
    def_trigger = def_trigger
        .child(text(def_label).font(k.ty.text_small).color(k.c.text_base))
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(k.c.icon_muted));

    let def_picker = Popover::new("default-model-popover")
        .trigger(def_trigger)
        .open(def_open)
        .placement(Placement::BottomEnd)
        .width(320.0)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(default_model_list(s, k, false))
        .build(k, layer);

    out = out.child(setting_row("Default model", k, def_picker));

    // 4. Slack triage judge model
    let judge_provider = s
        .settings
        .slack_judge
        .as_ref()
        .map(|m| m.provider.as_str())
        .unwrap_or("");
    let judge_label = s
        .settings
        .slack_judge
        .as_ref()
        .map(|m| {
            if m.model.is_empty() {
                "Default model".to_owned()
            } else {
                short_model_name(&m.model)
            }
        })
        .unwrap_or_else(|| "Default model".to_owned());

    let judge_open = matches!(s.popover, ActivePopover::SlackJudgePicker);
    let mut judge_trigger = row()
        .key("slack-judge-trigger")
        .role("button")
        .label("Choose Slack judge model")
        .focusable(true)
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(5.0)
        .radius(6.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_base)
        .hover_fill(k.c.hover)
        .on_press(|s: &mut AppState| {
            let next = !matches!(s.popover, ActivePopover::SlackJudgePicker);
            s.close_popovers();
            if next {
                s.popover = ActivePopover::SlackJudgePicker;
            }
        });
    if let Some(mark) = icons::provider_mark(s, judge_provider, 14.0, k) {
        judge_trigger = judge_trigger.child(mark);
    }
    judge_trigger = judge_trigger
        .child(text(judge_label).font(k.ty.text_small).color(k.c.text_base))
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(k.c.icon_muted));

    let judge_picker = Popover::new("slack-judge-popover")
        .trigger(judge_trigger)
        .open(judge_open)
        .placement(Placement::BottomEnd)
        .width(320.0)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(default_model_list(s, k, true))
        .build(k, layer);

    out = out.child(setting_row("Slack triage judge", k, judge_picker));

    // 5. Presets (flat list, matching portal/web)
    out = out.child(
        row()
            .w_full()
            .center_y()
            .justify_between()
            .pt(14.0)
            .pb(2.0)
            .child(text("Presets").font(k.ty.small).color(k.c.text_muted))
            .child(
                Button::new("New preset")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| s.start_edit_preset(None))
                    .build(k),
            ),
    );

    if s.model_picks.presets.is_empty() {
        out = out.child(
            text("No saved presets yet.")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
        );
    } else {
        for preset in &s.model_picks.presets {
            let p_edit = preset.clone();
            let p_del = preset.id.clone();
            let is_star_icon = matches!(preset.icon.trim(), "*" | "★" | "star");
            let title_el = if is_star_icon {
                row()
                    .center_y()
                    .gap(5.0)
                    .child(icon(&icons::STAR_FILLED, 12.0).color(k.c.warning.fg))
                    .child(text(&preset.name).font(k.ty.ui).color(k.c.text_base).truncate())
            } else if preset.icon.is_empty() {
                row().child(text(&preset.name).font(k.ty.ui).color(k.c.text_base).truncate())
            } else {
                row().child(
                    text(format!("{} {}", preset.icon, preset.name))
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .truncate(),
                )
            };
            let mut item = row()
                .w_full()
                .center_y()
                .gap(10.0)
                .px(6.0)
                .py(7.0)
                .radius(6.0)
                .hover_fill(k.c.hover);

            if let Some(mark) = icons::provider_mark(s, &preset.pick.provider, 16.0, k) {
                item = item.child(mark);
            }

            item = item
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(1.0)
                        .child(title_el)
                        .child(
                            text(preset.details())
                                .font(k.ty.small)
                                .color(k.c.text_muted)
                                .truncate(),
                        ),
                )
                .child(
                    Button::new("Edit")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.start_edit_preset(Some(p_edit.clone()));
                        })
                        .build(k),
                )
                .child(
                    Button::new("Delete")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.model_picks.presets.retain(|x| x.id != p_del);
                            if !s.demo_mode {
                                s.send_cmd(BackendCmd::RemoveModelPreset {
                                    id: p_del.clone(),
                                });
                            }
                        })
                        .build(k),
                );
            out = out.child(item);
        }
    }

    // 6. Voice (if available)
    if let Some(ref voice) = s.settings.voice {
        out = out.child(section_heading("Voice", k));

        let mut providers_row = row().w_full().flex_wrap().gap(6.0);
        providers_row = providers_row.child(
            Button::new("Off")
                .variant(if voice.active.is_none() {
                    ButtonVariant::Submit
                } else {
                    ButtonVariant::Neutral
                })
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    s.send_cmd(BackendCmd::SetVoiceActive { id: None });
                })
                .build(k),
        );
        for vp in &voice.providers {
            let active = voice.active.as_deref() == Some(vp.id.as_str());
            let vid = vp.id.clone();
            let label = if vp.voice_name.is_empty() {
                format!("{} · {}", vp.kind, vp.voice)
            } else {
                format!("{} · {}", vp.kind, vp.voice_name)
            };
            providers_row = providers_row.child(
                Button::new(label)
                    .variant(if active {
                        ButtonVariant::Submit
                    } else {
                        ButtonVariant::Neutral
                    })
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.send_cmd(BackendCmd::SetVoiceActive {
                            id: Some(vid.clone()),
                        });
                    })
                    .build(k),
            );
        }

        let speeds = [0.9_f64, 1.0, 1.15, 1.25];
        let speed_labels = ["0.9x", "1.0x", "1.15x", "1.25x"];
        let active_speed = speeds.iter().position(|sp| (voice.speed - sp).abs() < 0.03);
        let speed_seg = SegmentedControl::new(&speed_labels, active_speed)
            .label("Voice speed")
            .fit()
            .on_pick(move |s: &mut AppState, i, _| {
                if let Some(&sp) = speeds.get(i) {
                    s.send_cmd(BackendCmd::SetVoiceSpeed { speed: sp });
                }
            })
            .build(k);

        out = out
            .child(providers_row)
            .child(setting_row("Voice speed", k, speed_seg));
    }

    // 7. Local Hex dictation (when available on the server)
    if let Some(ref dict) = s.dictation.server
        && dict.available
    {
        if s.settings.voice.is_none() {
            out = out.child(section_heading("Voice", k));
        }

        let enabled = dict.enabled;
        out = out.child(setting_row(
            "Dictation",
            k,
            Switch::new(enabled)
                .label("Dictation")
                .hide_label()
                .on_toggle(move |s: &mut AppState| {
                    s.update_dictation(DictationUpdate {
                        enabled: Some(!enabled),
                        ..Default::default()
                    });
                })
                .build(k)
                .key("dictation-toggle"),
        ));

        if enabled {
            out = out.child(dictation_model_row(s, dict, k, layer));
        }
    }

    out
}

fn dictation_model_row(
    s: &AppState,
    dict: &DictationState,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let models = dict.models.as_deref().unwrap_or(&s.dictation.models);
    let current_label = models
        .iter()
        .find(|m| m.id == dict.model)
        .map(dictation_model_label)
        .unwrap_or_else(|| dict.model.clone());

    let mut controls = row().center_y().gap(8.0);

    if let Some(status_text) = dictation_status_text(&dict.status, dict.progress) {
        controls = controls.child(
            row()
                .center_y()
                .gap(5.0)
                .child(icon(&icons::LOADER, 12.0).color(k.c.icon_muted))
                .child(text(status_text).font(k.ty.small).color(k.c.text_muted)),
        );
    }

    if dict.status == "error" {
        if let Some(ref err) = dict.error
            && !err.is_empty()
        {
            controls = controls.child(
                text(err)
                    .font(k.ty.small)
                    .color(k.c.danger.fg)
                    .max_w(200.0)
                    .truncate(),
            );
        }
        controls = controls.child(
            Button::new("Retry")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    s.update_dictation(DictationUpdate {
                        prepare: Some(true),
                        ..Default::default()
                    });
                })
                .build(k)
                .key("dictation-retry-btn"),
        );
    }

    let open = matches!(s.popover, ActivePopover::DictationModelPicker);
    let trigger = row()
        .key("dictation-model-trigger")
        .role("button")
        .label("Choose dictation model")
        .focusable(true)
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(5.0)
        .radius(6.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_base)
        .hover_fill(k.c.hover)
        .on_press(|s: &mut AppState| {
            let next = !matches!(s.popover, ActivePopover::DictationModelPicker);
            s.close_popovers();
            if next {
                s.popover = ActivePopover::DictationModelPicker;
                if !s.demo_mode && s.dictation.models.is_empty() {
                    s.send_cmd(BackendCmd::LoadDictation {
                        include_models: true,
                    });
                }
            }
        })
        .child(
            text(current_label)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .max_w(220.0)
                .truncate(),
        )
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(k.c.icon_muted));

    let picker = Popover::new("dictation-model-popover")
        .trigger(trigger)
        .open(open)
        .placement(Placement::BottomEnd)
        .width(300.0)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(dictation_model_list(s, dict, k))
        .build(k, layer);

    controls = controls.child(picker);
    setting_row("Dictation model", k, controls)
}

fn dictation_model_list(s: &AppState, dict: &DictationState, k: &Kit) -> El {
    let filter = s
        .settings
        .dictation_model_filter
        .text
        .trim()
        .to_ascii_lowercase();
    let models = dict.models.as_deref().unwrap_or(&s.dictation.models);

    let mut list = col()
        .w_full()
        .max_h(240.0)
        .gap(3.0)
        .scroll(ScrollSpec::default());

    if models.is_empty() {
        let id = dict.model.clone();
        list = list.child(
            row()
                .w_full()
                .center_y()
                .gap(6.0)
                .px(8.0)
                .py(6.0)
                .radius(6.0)
                .fill(k.c.pressed)
                .child(
                    text(id)
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .truncate(),
                )
                .child(icon(&icons::CHECK, 13.0).color(k.c.icon_base)),
        );
    } else {
        for m in models {
            let label = dictation_model_label(m);
            if !filter.is_empty()
                && !label.to_ascii_lowercase().contains(&filter)
                && !m.id.to_ascii_lowercase().contains(&filter)
            {
                continue;
            }
            let active = m.id == dict.model;
            let mid = m.id.clone();
            list = list.child(
                row()
                    .key(format!("dictation-model-opt-{}", m.id))
                    .role("button")
                    .label(&label)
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
                    .on_press(move |s: &mut AppState| {
                        s.settings.dictation_model_filter = TextEdit::default();
                        s.close_popovers();
                        s.update_dictation(DictationUpdate {
                            model: Some(mid.clone()),
                            ..Default::default()
                        });
                    })
                    .child(
                        text(label)
                            .font(k.ty.text_small)
                            .color(k.c.text_base)
                            .grow(1.0)
                            .truncate(),
                    )
                    .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base))),
            );
        }
    }

    col()
        .w_full()
        .gap(8.0)
        .child(
            TextInput::new(&s.settings.dictation_model_filter)
                .width(None)
                .placeholder("Filter dictation models...")
                .label("Filter dictation models")
                .on_edit(|s: &mut AppState| &mut s.settings.dictation_model_filter)
                .build(k),
        )
        .child(list)
}

fn default_model_list(s: &AppState, k: &Kit, for_slack_judge: bool) -> El {
    let filter = s
        .settings
        .default_model_filter
        .text
        .trim()
        .to_ascii_lowercase();
    let active_choice = if for_slack_judge {
        s.settings.slack_judge.as_ref()
    } else {
        s.default_model.as_ref()
    };

    let mut list = col()
        .w_full()
        .max_h(260.0)
        .gap(3.0)
        .scroll(ScrollSpec::default());

    if let Some(ref mc) = s.default_model {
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
            let mut hdr = row().center_y().gap(6.0).px(6.0).pt(4.0).pb(2.0);
            if let Some(mark) = icons::provider_mark(s, &prov.provider, 13.0, k) {
                hdr = hdr.child(mark);
            }
            hdr = hdr.child(
                text(&prov.label)
                    .font(k.ty.small_medium)
                    .color(k.c.text_faint),
            );
            list = list.child(hdr);
            for m in matching {
                let active = active_choice
                    .is_some_and(|a| a.model == *m && a.provider == prov.provider);
                let p = prov.provider.clone();
                let mn = m.clone();
                list = list.child(
                    row()
                        .role("button")
                        .label(m)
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
                        .on_press(move |s: &mut AppState| {
                            let pick = ModelSelection {
                                provider: Some(p.clone()),
                                model: Some(mn.clone()),
                                ..Default::default()
                            };
                            s.close_popovers();
                            if for_slack_judge {
                                s.send_cmd(BackendCmd::SetSlackJudge { pick });
                            } else if s.demo_mode {
                                if let Some(ref mut d) = s.default_model {
                                    d.provider = p.clone();
                                    d.model = mn.clone();
                                }
                            } else {
                                s.send_cmd(BackendCmd::SetDefaultModel { pick });
                            }
                        })
                        .child(
                            text(short_model_name(m))
                                .font(k.ty.text_small)
                                .color(k.c.text_base)
                                .grow(1.0)
                                .truncate(),
                        )
                        .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base))),
                );
            }
        }
    } else {
        list = list.child(el().padding(8.0).child(
            text("No providers loaded.")
                .font(k.ty.small)
                .color(k.c.text_muted),
        ));
    }

    col()
        .w_full()
        .gap(8.0)
        .child(
            TextInput::new(&s.settings.default_model_filter)
                .width(None)
                .placeholder("Filter models...")
                .label("Filter models")
                .on_edit(|s: &mut AppState| &mut s.settings.default_model_filter)
                .build(k),
        )
        .child(list)
}
