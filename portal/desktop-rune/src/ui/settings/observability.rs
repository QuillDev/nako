use super::section_card;
use crate::backend::BackendCmd;
use crate::model::{format_datetime, format_duration_ms};
use crate::state::AppState;
use crate::theme::NakoColors;
use rune::{Color, El, col, el, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Kit, Spinner, Switch, TextInput,
};

pub fn errors_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let controls = row()
        .w_full()
        .center_y()
        .justify_between()
        .child(
            text("Recent tool and turn failures.")
                .font(k.ty.small)
                .color(c.muted_fg),
        )
        .child(
            row()
                .center_y()
                .gap(8.0)
                .child(text("Include shell exits").font(k.ty.small).color(c.muted_fg))
                .child(
                    Switch::new(s.settings.errors_shell)
                        .label("Include shell exits")
                        .hide_label()
                        .on_toggle(|s: &mut AppState| {
                            let on = !s.settings.errors_shell;
                            s.settings.errors_shell = on;
                            s.settings.errors_loading = true;
                            s.send_cmd(BackendCmd::LoadErrors {
                                before: None,
                                shell: on,
                            });
                        })
                        .build(k),
                ),
        );

    let mut list = col().w_full().gap(8.0).child(controls);
    if s.settings.errors_loading && s.settings.errors.is_empty() {
        list = list.child(
            row()
                .center_y()
                .gap(8.0)
                .child(Spinner::new().build(k))
                .child(text("Loading errors...").font(k.ty.text_small).color(c.muted_fg)),
        );
    } else if s.settings.errors.is_empty() {
        list = list.child(
            text("No errors recorded.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else {
        for err in &s.settings.errors {
            let sid = err.session.clone();
            let title = err
                .title
                .as_deref()
                .filter(|t| !t.is_empty())
                .unwrap_or(&err.session);
            list = list.child(
                col()
                    .w_full()
                    .gap(4.0)
                    .padding(10.0)
                    .radius(8.0)
                    .fill(c.secondary)
                    .child(
                        row()
                            .w_full()
                            .center_y()
                            .gap(6.0)
                            .child(
                                Badge::new(&err.kind)
                                    .variant(BadgeVariant::Danger)
                                    .build(k),
                            )
                            .child(
                                text(err.tool.as_deref().unwrap_or(&err.source))
                                    .font(k.ty.mono)
                                    .color(c.fg),
                            )
                            .child(
                                text(format_datetime(err.at))
                                    .font(k.ty.small)
                                    .color(c.faint_fg)
                                    .grow(1.0),
                            )
                            .child(
                                Button::new(title)
                                    .variant(ButtonVariant::Ghost)
                                    .control_size(ControlSize::Small)
                                    .on_press_tx(move |s: &mut AppState, tx| {
                                        s.open_session(sid.clone(), tx);
                                    })
                                    .build(k),
                            ),
                    )
                    .child(
                        text(&err.detail)
                            .font(k.ty.mono)
                            .color(c.muted_fg)
                            .wrap()
                            .selectable(true),
                    ),
            );
        }
        if let Some(before) = s.settings.errors_before {
            let shell = s.settings.errors_shell;
            list = list.child(
                Button::new("Load older")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.settings.errors_loading = true;
                        s.send_cmd(BackendCmd::LoadErrors {
                            before: Some(before),
                            shell,
                        });
                    })
                    .build(k),
            );
        }
    }

    section_card("Errors", k, c, list)
}

pub fn performance_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut out = col().w_full().gap(14.0);

    if let Some(ref tl) = s.settings.timeline {
        let mut steps = col().w_full().gap(6.0);
        for st in &tl.steps {
            let label = st
                .tool
                .as_deref()
                .map(|t| format!("{} · {t}", st.phase))
                .unwrap_or_else(|| st.phase.clone());
            let pct = if tl.ms > 0.0 {
                ((st.ms / tl.ms) * 100.0).clamp(2.0, 100.0)
            } else {
                2.0
            };
            steps = steps.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .child(text(format!("r{}", st.round)).font(k.ty.mono).color(c.faint_fg))
                    .child(
                        text(label)
                            .font(k.ty.small)
                            .color(if st.failed.unwrap_or(false) {
                                c.destructive
                            } else {
                                c.fg
                            })
                            .w(200.0)
                            .truncate(),
                    )
                    .child(
                        row()
                            .grow(1.0)
                            .h(8.0)
                            .radius(4.0)
                            .fill(c.secondary)
                            .child(
                                el().grow(pct as f32)
                                    .h(8.0)
                                    .radius(4.0)
                                    .fill(if st.failed.unwrap_or(false) {
                                        c.destructive
                                    } else {
                                        c.primary
                                    }),
                            )
                            .child(el().grow((100.0 - pct as f32).max(0.0))),
                    )
                    .child(
                        text(format_duration_ms(st.ms))
                            .font(k.ty.mono)
                            .color(c.muted_fg),
                    ),
            );
        }

        out = out.child(section_card(
            &format!(
                "Turn #{} · {} ({})",
                tl.id,
                format_duration_ms(tl.ms),
                tl.model.as_deref().unwrap_or("unknown")
            ),
            k,
            c,
            col()
                .w_full()
                .gap(8.0)
                .child(steps)
                .child(
                    Button::new("Close timeline")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.settings.timeline = None)
                        .build(k),
                ),
        ));
    }

    let mut list = col().w_full().gap(6.0);
    if s.settings.timings_loading && s.settings.timings.is_empty() {
        list = list.child(
            row()
                .center_y()
                .gap(8.0)
                .child(Spinner::new().build(k))
                .child(text("Loading turn timings...").font(k.ty.text_small).color(c.muted_fg)),
        );
    } else if s.settings.timings.is_empty() {
        list = list.child(
            text("No turn timings recorded yet.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else {
        for turn in &s.settings.timings {
            let tid = turn.id;
            let title = turn
                .title
                .as_deref()
                .filter(|t| !t.is_empty())
                .unwrap_or(&turn.session);
            list = list.child(
                row()
                    .role("button")
                    .label(format!("Inspect turn {}", turn.id))
                    .focusable(true)
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .px(10.0)
                    .py(8.0)
                    .radius(8.0)
                    .fill(c.secondary)
                    .hover_fill(c.hover)
                    .on_press(move |s: &mut AppState| {
                        s.send_cmd(BackendCmd::LoadTurnTimeline { turn_id: tid });
                    })
                    .child(text(title).font(k.ty.ui).color(c.fg).grow(1.0).truncate())
                    .child(
                        text(turn.model.as_deref().unwrap_or(""))
                            .font(k.ty.small)
                            .color(c.muted_fg),
                    )
                    .child(
                        text(format!("{}r", turn.rounds))
                            .font(k.ty.small)
                            .color(c.faint_fg),
                    )
                    .child(
                        text(format_duration_ms(turn.ms))
                            .font(k.ty.mono)
                            .color(c.fg),
                    ),
            );
        }
        if let Some(before) = s.settings.timings_before {
            list = list.child(
                Button::new("Load older")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.settings.timings_loading = true;
                        s.send_cmd(BackendCmd::LoadTimings {
                            session: s.last_chat_route.clone(),
                            before: Some(before),
                        });
                    })
                    .build(k),
            );
        }
    }

    out.child(section_card("Recent turns", k, c, list))
}

pub fn usage_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    if s.settings.usage_loading && s.settings.usage.is_none() {
        return section_card(
            "Provider usage",
            k,
            c,
            row()
                .center_y()
                .gap(8.0)
                .child(Spinner::new().build(k))
                .child(text("Loading usage...").font(k.ty.text_small).color(c.muted_fg)),
        );
    }
    if s.settings.usage_unavailable {
        return section_card(
            "Provider usage",
            k,
            c,
            text("Usage tracking is not available on this server.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    }

    let Some(ref usage) = s.settings.usage else {
        return section_card(
            "Provider usage",
            k,
            c,
            text("No usage data yet.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    };

    let mut out = col().w_full().gap(14.0);
    for prov in &usage.providers {
        let mut pbody = col().w_full().gap(10.0);
        for acct in &prov.accounts {
            let mut acol = col()
                .w_full()
                .gap(6.0)
                .padding(10.0)
                .radius(8.0)
                .fill(c.secondary)
                .child(text(&acct.label).font(k.ty.ui_medium).color(c.fg));

            for win in &acct.windows {
                let pct = win.used_percent.clamp(0.0, 100.0);
                let fill = if pct >= 90.0 {
                    c.destructive
                } else if pct >= 70.0 {
                    c.status_needs_you
                } else {
                    c.primary
                };
                acol = acol.child(
                    col()
                        .w_full()
                        .gap(4.0)
                        .child(
                            row()
                                .w_full()
                                .justify_between()
                                .child(text(&win.label).font(k.ty.small).color(c.muted_fg))
                                .child(
                                    text(format!("{pct:.0}%"))
                                        .font(k.ty.mono)
                                        .color(c.fg),
                                ),
                        )
                        .child(
                            row()
                                .w_full()
                                .h(7.0)
                                .radius(3.5)
                                .fill(c.card)
                                .child(el().grow(pct as f32).h(7.0).radius(3.5).fill(fill))
                                .child(el().grow((100.0 - pct as f32).max(0.0))),
                        ),
                );
            }

            if let Some(ref note) = acct.note {
                acol = acol.child(text(note).font(k.ty.small).color(c.muted_fg).wrap());
            }

            if let Some(ref resets) = acct.resets
                && resets.usable
            {
                let mut rbar = row().w_full().flex_wrap().gap(6.0).pt(4.0);
                let acct_name = resets
                    .account
                    .clone()
                    .unwrap_or_else(|| acct.label.clone());
                if let Some(ref opts) = resets.options {
                    for opt in opts.iter().filter(|o| o.usable) {
                        let p = prov.provider.clone();
                        let a = acct_name.clone();
                        let g = opt.id.clone();
                        rbar = rbar.child(
                            Button::new(format!("Reset: {}", opt.label))
                                .variant(ButtonVariant::Neutral)
                                .control_size(ControlSize::Small)
                                .on_press(move |s: &mut AppState| {
                                    s.send_cmd(BackendCmd::RedeemUsageReset {
                                        provider: p.clone(),
                                        account: a.clone(),
                                        grant: g.clone(),
                                    });
                                })
                                .build(k),
                        );
                    }
                } else {
                    let p = prov.provider.clone();
                    let a = acct_name;
                    rbar = rbar.child(
                        Button::new("Redeem usage reset")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                s.send_cmd(BackendCmd::RedeemUsageReset {
                                    provider: p.clone(),
                                    account: a.clone(),
                                    grant: String::new(),
                                });
                            })
                            .build(k),
                    );
                }
                acol = acol.child(rbar);
            }

            pbody = pbody.child(acol);
        }
        out = out.child(section_card(&prov.label, k, c, pbody));
    }
    out
}

pub fn logs_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut plat_row = row().flex_wrap().gap(6.0);
    for (val, lbl) in [("", "All"), ("slack", "Slack"), ("discord", "Discord")] {
        let active = s.settings.log_platform == val;
        let v = val.to_owned();
        plat_row = plat_row.child(
            Button::new(lbl)
                .variant(if active {
                    ButtonVariant::Submit
                } else {
                    ButtonVariant::Neutral
                })
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.settings.log_platform = v.clone();
                    s.trigger_gateway_log_load(None);
                })
                .build(k),
        );
    }

    let filters = col()
        .w_full()
        .gap(8.0)
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .gap(8.0)
                .child(plat_row)
                .child(
                    row()
                        .center_y()
                        .gap(6.0)
                        .child(text("Only to Nako").font(k.ty.small).color(c.muted_fg))
                        .child(
                            Switch::new(s.settings.log_to_nako)
                                .label("Only messages to Nako")
                                .hide_label()
                                .on_toggle(|s: &mut AppState| {
                                    s.settings.log_to_nako = !s.settings.log_to_nako;
                                    s.trigger_gateway_log_load(None);
                                })
                                .build(k),
                        ),
                ),
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .child(
                    el().grow(1.0).min_w(0.0).child(
                        TextInput::new(&s.settings.log_text)
                            .width(None)
                            .placeholder("Filter log text...")
                            .label("Filter gateway log")
                            .on_edit(|s: &mut AppState| &mut s.settings.log_text)
                            .on_submit(|s: &mut AppState, _| s.trigger_gateway_log_load(None))
                            .build(k),
                    ),
                )
                .child(
                    Button::new("Search")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.trigger_gateway_log_load(None))
                        .build(k),
                ),
        );

    let mut list = col().w_full().gap(6.0).child(filters);
    if s.settings.log_loading && s.settings.log_rows.is_empty() {
        list = list.child(
            row()
                .center_y()
                .gap(8.0)
                .child(Spinner::new().build(k))
                .child(text("Loading gateway logs...").font(k.ty.text_small).color(c.muted_fg)),
        );
    } else if s.settings.log_rows.is_empty() {
        list = list.child(
            text("No gateway log entries match.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else {
        for row_item in &s.settings.log_rows {
            let selected = s.settings.log_selected_key.as_deref() == Some(row_item.key.as_str());
            let key_toggle = row_item.key.clone();
            let who = row_item
                .user_name
                .as_deref()
                .or(row_item.user_id.as_deref())
                .unwrap_or("unknown");
            let chan = row_item
                .channel_name
                .as_deref()
                .unwrap_or(&row_item.channel);
            let mut item_col = col()
                .w_full()
                .gap(4.0)
                .px(10.0)
                .py(7.0)
                .radius(7.0)
                .fill(if selected {
                    c.accent_surface
                } else {
                    c.secondary
                })
                .child(
                    row()
                        .role("button")
                        .label(format!("{who} in {chan}"))
                        .focusable(true)
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .on_press(move |s: &mut AppState| {
                            if s.settings.log_selected_key.as_deref() == Some(key_toggle.as_str()) {
                                s.settings.log_selected_key = None;
                            } else {
                                s.settings.log_selected_key = Some(key_toggle.clone());
                            }
                        })
                        .child(
                            Badge::new(&row_item.platform)
                                .variant(BadgeVariant::Subtle)
                                .build(k),
                        )
                        .child(text(chan).font(k.ty.small_medium).color(c.muted_fg))
                        .child(text(who).font(k.ty.small).color(c.fg))
                        .child(
                            text(format_datetime(row_item.at))
                                .font(k.ty.small)
                                .color(c.faint_fg)
                                .grow(1.0),
                        )
                        .child(if let Some(ref out) = row_item.outcome {
                            Badge::new(out).variant(BadgeVariant::Subtle).build(k)
                        } else {
                            el().fill(Color::TRANSPARENT)
                        }),
                )
                .child(
                    text(&row_item.text)
                        .font(k.ty.text_small)
                        .color(c.fg)
                        .wrap(),
                );

            if selected
                && let Some(ref sid) = row_item.session
            {
                let open_sid = sid.clone();
                item_col = item_col.child(
                    row().pt(4.0).child(
                        Button::new("Open chat")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press_tx(move |s: &mut AppState, tx| {
                                s.open_session(open_sid.clone(), tx);
                            })
                            .build(k),
                    ),
                );
            }
            list = list.child(item_col);
        }

        if let Some(before) = s.settings.log_before {
            list = list.child(
                Button::new("Load older")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| s.trigger_gateway_log_load(Some(before)))
                    .build(k),
            );
        }
    }

    section_card("Gateway log", k, c, list)
}
