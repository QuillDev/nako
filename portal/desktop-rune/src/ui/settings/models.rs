use super::section_card;
use crate::backend::BackendCmd;
use crate::icons;
use crate::model::ModelSelection;
use crate::state::{AppState, short_model_name};
use crate::theme::NakoColors;
use rune::{Color, El, ScrollSpec, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Kit, Placement, Popover, Switch, TextInput,
};

pub fn view(s: &AppState, k: &Kit, c: &NakoColors, layer: &mut Vec<El>) -> El {
    let mut out = col().w_full().gap(14.0);

    // 1. Default model + Signoff + Active profile
    let def_label = s
        .default_model
        .as_ref()
        .map(|m| {
            if m.model.is_empty() {
                "automatic".to_owned()
            } else {
                format!("{} ({})", short_model_name(&m.model), m.provider)
            }
        })
        .unwrap_or_else(|| "Loading...".to_owned());

    let def_trigger = row()
        .key("default-model-trigger")
        .role("button")
        .label("Choose default model")
        .focusable(true)
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(6.0)
        .radius(8.0)
        .fill(c.secondary)
        .border(1.0, c.border_strong)
        .hover_fill(c.hover)
        .on_press(|s: &mut AppState| {
            let next = !s.settings.default_model_picker_open;
            s.close_popovers();
            s.settings.default_model_picker_open = next;
        })
        .child(text(def_label).font(k.ty.text_small).color(c.fg))
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(c.muted_fg));

    let def_picker = Popover::new("default-model-popover")
        .trigger(def_trigger)
        .open(s.settings.default_model_picker_open)
        .placement(Placement::BottomStart)
        .width(340.0)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.settings.default_model_picker_open = false)
        .child(default_model_list(s, k, c, false))
        .build(k, layer);

    let mut general_rows = col()
        .w_full()
        .gap(12.0)
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .gap(12.0)
                .child(
                    col()
                        .gap(2.0)
                        .child(text("Default model").font(k.ty.ui_medium).color(c.fg))
                        .child(
                            text("Used for new chats unless overridden.")
                                .font(k.ty.small)
                                .color(c.muted_fg),
                        ),
                )
                .child(def_picker),
        )
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .gap(12.0)
                .child(
                    col()
                        .gap(2.0)
                        .child(text("Reply signoff").font(k.ty.ui_medium).color(c.fg))
                        .child(
                            text("Append a short lowercase aside at the end of replies.")
                                .font(k.ty.small)
                                .color(c.muted_fg),
                        ),
                )
                .child(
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
                ),
        );

    if let Some(ref profiles) = s.settings.profiles
        && !profiles.profiles.is_empty()
    {
        let mut p_btns = row().flex_wrap().gap(6.0);
        for p in &profiles.profiles {
            let active = *p == profiles.profile;
            let pname = p.clone();
            p_btns = p_btns.child(
                Button::new(p)
                    .variant(if active {
                        ButtonVariant::Submit
                    } else {
                        ButtonVariant::Neutral
                    })
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        if let Some(ref mut pr) = s.settings.profiles {
                            pr.profile = pname.clone();
                        }
                        if !s.demo_mode {
                            s.send_cmd(BackendCmd::SetProfile {
                                profile: pname.clone(),
                            });
                        }
                    })
                    .build(k),
            );
        }
        general_rows = general_rows.child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .gap(12.0)
                .child(text("Active profile").font(k.ty.ui_medium).color(c.fg))
                .child(p_btns),
        );
    }

    out = out.child(section_card("Defaults & profile", k, c, general_rows));

    // 2. Presets
    let mut presets_body = col().w_full().gap(8.0);
    if s.model_picks.presets.is_empty() {
        presets_body = presets_body.child(
            text("No saved presets yet.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else {
        for preset in &s.model_picks.presets {
            let p_edit = preset.clone();
            let p_del = preset.id.clone();
            let title = if preset.icon.is_empty() {
                preset.name.clone()
            } else {
                format!("{} {}", preset.icon, preset.name)
            };
            presets_body = presets_body.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .px(10.0)
                    .py(8.0)
                    .radius(8.0)
                    .fill(c.secondary)
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(2.0)
                            .child(text(title).font(k.ty.ui_medium).color(c.fg).truncate())
                            .child(
                                text(preset.details())
                                    .font(k.ty.small)
                                    .color(c.muted_fg)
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
                    ),
            );
        }
    }
    presets_body = presets_body.child(
        row().w_full().pt(4.0).child(
            Button::new("New preset")
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| s.start_edit_preset(None))
                .build(k),
        ),
    );
    out = out.child(section_card("Presets", k, c, presets_body));

    // 3. Slack judge model
    let judge_label = s
        .settings
        .slack_judge
        .as_ref()
        .map(|m| {
            if m.model.is_empty() {
                "Default model".to_owned()
            } else {
                format!("{} ({})", short_model_name(&m.model), m.provider)
            }
        })
        .unwrap_or_else(|| "Default model".to_owned());

    let judge_trigger = row()
        .key("slack-judge-trigger")
        .role("button")
        .label("Choose Slack judge model")
        .focusable(true)
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(6.0)
        .radius(8.0)
        .fill(c.secondary)
        .border(1.0, c.border_strong)
        .hover_fill(c.hover)
        .on_press(|s: &mut AppState| {
            let next = !s.settings.slack_judge_picker_open;
            s.close_popovers();
            s.settings.slack_judge_picker_open = next;
        })
        .child(text(judge_label).font(k.ty.text_small).color(c.fg))
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(c.muted_fg));

    let judge_picker = Popover::new("slack-judge-popover")
        .trigger(judge_trigger)
        .open(s.settings.slack_judge_picker_open)
        .placement(Placement::BottomStart)
        .width(340.0)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.settings.slack_judge_picker_open = false)
        .child(default_model_list(s, k, c, true))
        .build(k, layer);

    out = out.child(section_card(
        "Slack triage judge",
        k,
        c,
        row()
            .w_full()
            .center_y()
            .justify_between()
            .gap(12.0)
            .child(
                text("Model used to decide whether to respond in group Slack channels.")
                    .font(k.ty.small)
                    .color(c.muted_fg)
                    .grow(1.0)
                    .wrap(),
            )
            .child(judge_picker),
    ));

    // 4. Voice (if available)
    if let Some(ref voice) = s.settings.voice {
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

        let mut speed_row = row().w_full().center_y().gap(6.0);
        for sp in [0.9_f64, 1.0, 1.15, 1.25] {
            let active = (voice.speed - sp).abs() < 0.03;
            speed_row = speed_row.child(
                Button::new(format!("{sp:.2}x"))
                    .variant(if active {
                        ButtonVariant::Submit
                    } else {
                        ButtonVariant::Neutral
                    })
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.send_cmd(BackendCmd::SetVoiceSpeed { speed: sp });
                    })
                    .build(k),
            );
        }

        out = out.child(section_card(
            "Voice",
            k,
            c,
            col()
                .w_full()
                .gap(10.0)
                .child(providers_row)
                .child(speed_row),
        ));
    }

    out
}

fn default_model_list(s: &AppState, k: &Kit, c: &NakoColors, for_slack_judge: bool) -> El {
    let filter = s.settings.default_model_filter.text.trim().to_ascii_lowercase();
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
            list = list.child(
                text(&prov.label)
                    .font(k.ty.small_medium)
                    .color(c.faint_fg)
                    .px(6.0)
                    .py(2.0),
            );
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
                        .px(8.0)
                        .py(6.0)
                        .radius(6.0)
                        .fill(if active {
                            c.primary_soft
                        } else {
                            Color::TRANSPARENT
                        })
                        .hover_fill(c.hover)
                        .on_press(move |s: &mut AppState| {
                            let pick = ModelSelection {
                                provider: Some(p.clone()),
                                model: Some(mn.clone()),
                                ..Default::default()
                            };
                            if for_slack_judge {
                                s.settings.slack_judge_picker_open = false;
                                s.send_cmd(BackendCmd::SetSlackJudge { pick });
                            } else {
                                s.settings.default_model_picker_open = false;
                                if s.demo_mode {
                                    if let Some(ref mut d) = s.default_model {
                                        d.provider = p.clone();
                                        d.model = mn.clone();
                                    }
                                } else {
                                    s.send_cmd(BackendCmd::SetDefaultModel { pick });
                                }
                            }
                        })
                        .child(
                            text(short_model_name(m))
                                .font(k.ty.text_small)
                                .color(if active { c.primary } else { c.fg }),
                        ),
                );
            }
        }
    } else {
        list = list.child(el().padding(8.0).child(
            text("No providers loaded.")
                .font(k.ty.small)
                .color(c.muted_fg),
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
