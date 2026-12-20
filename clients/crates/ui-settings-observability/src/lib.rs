#![forbid(unsafe_code)]

use nako_client_backend_types::{BackendCmd, Setting};
use nako_client_ui_common::icons;
use nako_client_model::{format_datetime, format_duration_ms};
use nako_client_contracts::UsageWindow;
use nako_client_state::{AppState, Feedback};
use nako_rune_ui::theme::group_color;
use nako_client_ui_common::skeleton;
use nako_rune_ui::{TextInput, dropdown};
use rune::{Color, El, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Kit, Progress, SegmentedControl,
    ComboboxOption, IconButton, IconButtonVariant, Placement, Switch,
};

pub fn errors_page(s: &AppState, k: &Kit) -> El {
    let controls = row()
        .w_full()
        .center_y()
        .justify_between()
        .pb(4.0)
        .child(
            text("Recent tool and turn failures.")
                .font(k.ty.small)
                .color(k.c.text_muted),
        )
        .child(
            row()
                .center_y()
                .gap(8.0)
                .child(
                    text("Include shell exits")
                        .font(k.ty.small)
                        .color(k.c.text_muted),
                )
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

    let mut list = col().w_full().gap(4.0).child(controls);
    if s.settings.errors_loading && s.settings.errors.is_empty() {
        list = list.child(skeleton::list_rows(5, true, k));
    } else if s.settings.errors.is_empty() {
        list = list.child(
            text("No errors recorded.")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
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
                    .py(10.0)
                    .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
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
                                    .color(k.c.text_base),
                            )
                            .child(
                                text(format_datetime(err.at))
                                    .font(k.ty.small)
                                    .color(k.c.text_faint)
                                    .grow(1.0),
                            )
                            .child(
                                Button::new(title)
                                    .variant(ButtonVariant::Ghost)
                                    .control_size(ControlSize::Small)
                                    .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                                        s.open_session(sid.clone(), tx);
                                    })
                                    .build(k),
                            ),
                    )
                    .child(
                        text(&err.detail)
                            .font(k.ty.mono)
                            .color(k.c.text_muted)
                            .wrap()
                            .selectable(true),
                    ),
            );
        }
        if let Some(before) = s.settings.errors_before {
            let shell = s.settings.errors_shell;
            list = list.child(
                row().pt(6.0).child(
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
                ),
            );
        }
    }

    list
}

pub fn performance_page(s: &AppState, k: &Kit) -> El {
    let mut out = col().w_full().gap(14.0);

    if let Some(ref tl) = s.settings.timeline {
        let mut steps = col().w_full().gap(8.0);
        for st in &tl.steps {
            let label = st
                .tool
                .as_deref()
                .map(|t| format!("r{} · {} · {t}", st.round, st.phase))
                .unwrap_or_else(|| format!("r{} · {}", st.round, st.phase));
            let frac = if tl.ms > 0.0 {
                (st.ms / tl.ms).clamp(0.02, 1.0) as f32
            } else {
                0.02
            };
            steps = steps.child(
                Progress::new(Some(frac))
                    .label(label)
                    .show_value()
                    .value_text(format_duration_ms(st.ms))
                    .build(k),
            );
        }

        out = out.child(
            col()
                .w_full()
                .gap(10.0)
                .pb(14.0)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .justify_between()
                        .child(
                            text(format!(
                                "Turn #{} · {} ({})",
                                tl.id,
                                format_duration_ms(tl.ms),
                                tl.model.as_deref().unwrap_or("unknown")
                            ))
                            .font(k.ty.ui_medium)
                            .color(k.c.text_base),
                        )
                        .child(
                            Button::new("Close")
                                .variant(ButtonVariant::Ghost)
                                .control_size(ControlSize::Small)
                                .on_press(|s: &mut AppState| s.settings.timeline = None)
                                .build(k),
                        ),
                )
                .child(steps),
        );
    }

    if s.last_chat_route.is_some() {
        out = out.child(
            row().child(
                SegmentedControl::new(
                    &["This chat", "All chats"],
                    Some(usize::from(s.settings.timings_all)),
                )
                .label("Turns from")
                .fit()
                .on_pick(|s: &mut AppState, idx, _| s.show_all_timings(idx == 1))
                .build(k),
            ),
        );
    }

    let mut list = col().w_full().gap(2.0);
    if s.settings.timings_loading && s.settings.timings.is_empty() {
        list = list.child(skeleton::list_rows(6, false, k));
    } else if s.settings.timings.is_empty() {
        list = list.child(
            text("No turn timings recorded yet.")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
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
                    .px(6.0)
                    .py(8.0)
                    .radius(6.0)
                    .hover_fill(k.c.hover)
                    .on_press(move |s: &mut AppState| {
                        s.send_cmd(BackendCmd::LoadTurnTimeline { turn_id: tid });
                    })
                    .child(text(title).font(k.ty.ui).color(k.c.text_base).grow(1.0).truncate())
                    .child(
                        text(turn.model.as_deref().unwrap_or(""))
                            .font(k.ty.small)
                            .color(k.c.text_muted),
                    )
                    .child(
                        text(format!("{}r", turn.rounds))
                            .font(k.ty.small)
                            .color(k.c.text_faint),
                    )
                    .child(
                        text(format_duration_ms(turn.ms))
                            .font(k.ty.mono)
                            .color(k.c.text_base),
                    ),
            );
        }
        if let Some(before) = s.settings.timings_before {
            list = list.child(
                row().pt(6.0).child(
                    Button::new("Load older")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.load_timings(Some(before));
                        })
                        .build(k),
                ),
            );
        }
    }

    out.child(list)
}

fn usage_period_label(raw: &str) -> &str {
    let low = raw.trim().to_ascii_lowercase();
    if low.contains("week") || low.contains("7d") || low.contains("7-d") {
        "Weekly"
    } else if low.contains("session") || low.contains("5h") || low.contains("5-h") {
        "5-hour"
    } else if low.contains("month") {
        "Monthly"
    } else {
        raw
    }
}

fn format_reset_time(raw: &str) -> Option<String> {
    let dt = chrono::DateTime::parse_from_rfc3339(raw).ok()?;
    let local = dt.with_timezone(&chrono::Local);
    Some(local.format("%a, %b %-d, %-I:%M %p").to_string())
}

/// How far through its window a limit is, from its reset time: where even use would put the bar.
fn usage_pace(win: &UsageWindow) -> Option<f32> {
    let low = win.label.to_ascii_lowercase();
    let period = if low.contains("week") || low.contains("7d") {
        chrono::Duration::days(7)
    } else if low.contains("session") || low.contains("5h") {
        chrono::Duration::hours(5)
    } else {
        return None;
    };
    let reset = chrono::DateTime::parse_from_rfc3339(win.resets_at.as_deref()?).ok()?;
    let left = reset.with_timezone(&chrono::Utc) - chrono::Utc::now();
    if left <= chrono::Duration::zero() || left > period {
        return None;
    }
    Some(1.0 - left.num_seconds() as f32 / period.num_seconds() as f32)
}

/// One limit: its name, a bar with a pacing line, and how much is used.
fn usage_row(win: &UsageWindow, label: &str, ink: Color, fill: Option<Color>, label_w: f32, bare: bool, k: &Kit) -> El {
    let pct = win.used_percent.clamp(0.0, 100.0);
    let mut bar = Progress::new(Some((pct / 100.0) as f32));
    if let Some(fill) = fill {
        bar = bar.color(fill);
    }
    let mut track = row().w_full().h(14.0).center_y().child(el().grow(1.0).min_w(0.0).child(bar.build(k)));
    if let Some(pace) = usage_pace(win) {
        track = track.child(
            row().absolute(0.0, 0.0).w_full().h_full()
                .child(el().w_frac(pace).h_full())
                .child(el().w(2.0).h_full().radius(1.0).fill(k.c.text_base.alpha(0.85))),
        );
    }
    row()
        .w_full()
        .center_y()
        .gap(12.0)
        .child(text(label).font(k.ty.ui).color(ink).w(label_w))
        .child(el().grow(1.0).min_w(0.0).child(track))
        .child(
            row().w(72.0).justify_end().child(
                text(if bare { format!("{pct:.0}%") } else { format!("{pct:.0}% used") })
                    .font(k.ty.text_small)
                    .color(if pct >= 100.0 { k.c.danger.fg } else { k.c.text_base }),
            ),
        )
}

/// Settings > Usage: flat hairline-separated provider sections with real ProviderMarks & Progress bars.
pub fn usage_page(s: &AppState, k: &Kit) -> El {
    if let Some(error) = &s.settings.usage_error {
        return text(error).font(k.ty.text_small).color(k.c.text_muted).wrap();
    }
    let Some(ref usage) = s.settings.usage else {
        return skeleton::usage_page(k);
    };
    if usage.providers.is_empty() {
        return text("No usage limits reported.")
            .font(k.ty.text_small)
            .color(k.c.text_muted);
    }

    let active_provider = s
        .default_model
        .as_ref()
        .map(|m| nako_client_model::model_provider_key(&m.provider));

    let mut out = col().w_full().gap(18.0);
    for (idx, prov) in usage.providers.iter().enumerate() {
        let agy = prov.provider == "antigravity";
        let is_last = idx + 1 == usage.providers.len();
        let is_active =
            active_provider == Some(nako_client_model::model_provider_key(&prov.provider));

        let mut heading = row().w_full().center_y().gap(8.0);
        if let Some(mark) = icons::provider_mark(s, &prov.provider, 20.0, k) {
            heading = heading.child(mark);
        }
        heading = heading.child(
            text(&prov.label)
                .font(k.ty.body_medium)
                .color(k.c.text_base),
        );
        if is_active {
            heading = heading.child(
                text("Default")
                    .font(k.ty.small)
                    .color(k.c.text_muted),
            );
        }

        let mut section = col().w_full().gap(12.0).child(heading);
        if !is_last {
            section = section
                .pb(18.0)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base);
        }

        if prov.accounts.is_empty() {
            section = section.child(skeleton::usage_account(idx, k));
        }
        for acct in &prov.accounts {
            let mut acol = col().w_full().gap(10.0);
            if !acct.label.is_empty() {
                acol = acol.child(text(&acct.label).font(k.ty.ui_medium).color(k.c.text_base));
            }
            if let Some(ref note) = acct.note {
                acol = acol.child(
                    text(note)
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .wrap(),
                );
            }

            let scoped: Vec<_> = acct.windows.iter().filter(|w| w.scope.is_some()).collect();
            for win in acct.windows.iter().filter(|w| w.scope.is_none()) {
                let short_lbl = if agy { &win.label } else { usage_period_label(&win.label) };
                let twin = short_lbl == "Weekly" && !scoped.is_empty();
                let label_w = if agy { 104.0 } else { 56.0 };
                let mut wcol = col().w_full().gap(4.0).child(usage_row(win, short_lbl, k.c.text_base, None, label_w, twin, k));
                if twin {
                    for extra in &scoped {
                        let name = extra.scope.as_deref().unwrap_or_default();
                        wcol = wcol.child(usage_row(extra, name, k.c.text_muted, Some(group_color("purple")), label_w, true, k));
                    }
                }
                if (agy || short_lbl == "Weekly")
                    && let Some(ref raw) = win.resets_at
                    && let Some(formatted) = format_reset_time(raw)
                {
                    wcol = wcol.child(
                        text(format!("Resets {formatted}"))
                            .font(k.ty.small)
                            .color(k.c.text_muted),
                    );
                }
                acol = acol.child(wcol);
            }

            if let Some(credits) = &acct.credits {
                let mut balance = credits.balance.round().to_string();
                let digits = balance.len();
                for offset in (3..digits).step_by(3) {
                    balance.insert(digits - offset, ',');
                }
                acol = acol.child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(12.0)
                        .child(text("Credits").font(k.ty.ui).color(k.c.text_base).w(56.0))
                        .child(
                            text(if credits.in_use { "In use" } else { "Standby" })
                                .font(k.ty.text_small)
                                .color(k.c.text_muted)
                                .grow(1.0),
                        )
                        .child(
                            text(format!("{balance} left"))
                                .font(k.ty.text_small)
                                .color(k.c.text_base),
                        ),
                );
            }

            let feedback = acct.resets.as_ref().and_then(|resets| {
                s.settings.feedback.get(&Setting::Reset(prov.provider.clone(), resets.account.clone()))
            });
            let applied = matches!(feedback, Some(Feedback::Done(_)));
            if let Some(ref resets) = acct.resets && (resets.usable || applied) {
                let mut rbar = row()
                    .w_full()
                    .center_y()
                    .justify_between()
                    .gap(8.0)
                    .pt(2.0);
                let count_summary = if resets.available > 0 {
                    let count = resets.available;
                    if count == 1 {
                        "1 reset available".to_owned()
                    } else {
                        format!("{count} resets available")
                    }
                } else {
                    "No resets available".to_owned()
                };
                rbar = rbar.child(
                    text(count_summary)
                        .font(k.ty.small)
                        .color(k.c.text_muted),
                );
                let acct_name = resets.account.clone();
                let mut btns = row().flex_wrap().gap(6.0);
                if applied {
                    btns = btns.min_h(26.0).center_y().child(icon(&icons::CHECK, 16.0).color(k.c.success.icon));
                } else if let Some(ref opts) = resets.options {
                    for opt in opts.iter().filter(|o| o.usable) {
                        let p = prov.provider.clone();
                        let a = acct_name.clone();
                        let g = opt.id.clone();
                        btns = btns.child(
                            Button::new(format!("Use {}", opt.label.to_ascii_lowercase()))
                                .variant(ButtonVariant::Neutral)
                                .control_size(ControlSize::Small)
                                .disabled(s.settings.usage_resetting.is_some())
                                .on_press(move |s: &mut AppState| {
                                    s.redeem_usage_reset(p.clone(), a.clone(), g.clone());
                                })
                                .build(k),
                        );
                    }
                } else {
                    let p = prov.provider.clone();
                    let a = acct_name;
                    btns = btns.child(
                        Button::new("Use reset")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .disabled(s.settings.usage_resetting.is_some())
                            .on_press(move |s: &mut AppState| {
                                s.redeem_usage_reset(p.clone(), a.clone(), String::new());
                            })
                            .build(k),
                    );
                }
                acol = acol.child(rbar.child(btns)).children(nako_client_ui_common::settings_ui::action_error(feedback, k));
            }

            section = section.child(acol);
        }
        out = out.child(section);
    }
    out
}

pub fn logs_page(s: &AppState, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut options = vec![
        ComboboxOption::new("", "All channels"),
        ComboboxOption::new("portal", "Portal"),
    ];
    options.extend(s.settings.log_sources.iter().map(|source| {
        ComboboxOption::new(&source.id, &source.label)
    }));
    let channel = dropdown(
        k,
        "gateway-channel",
        "Platform filter",
        Some(&s.settings.log_platform),
        &s.settings.log_picker,
        &options,
        |s: &mut AppState| &mut s.settings.log_picker,
    )
    .configure(|menu| {
        menu.placement(Placement::BottomStart)
            .menu_width(220.0)
            .search_placeholder("Search channels")
            .on_choose(|s: &mut AppState, id, _| {
                s.settings.log_platform = id.to_owned();
                if !s.demo_mode {
                    s.trigger_gateway_log_load(None);
                }
            })
    })
    .build(k, layer);

    let filters = col()
        .w_full()
        .gap(8.0)
        .pb(6.0)
        .child(
            row()
                .w_full()
                .flex_wrap()
                .center_y()
                .justify_between()
                .gap(8.0)
                .child(channel)
                .child(
                    row()
                        .center_y()
                        .gap(6.0)
                        .child(
                            text("Only to Nako")
                                .font(k.ty.small)
                                .color(k.c.text_muted),
                        )
                        .child(
                            Switch::new(s.settings.log_to_nako)
                                .label("Only messages to Nako")
                                .hide_label()
                                .on_toggle(|s: &mut AppState| {
                                    s.settings.log_to_nako = !s.settings.log_to_nako;
                                    if !s.demo_mode {
                                        s.trigger_gateway_log_load(None);
                                    }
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
                        TextInput::new("settings-log-text", &s.settings.log_text)
                            .width(None)
                            .placeholder("Filter log text...")
                            .label("Filter gateway log")
                            .on_edit(|s: &mut AppState| &mut s.settings.log_text)
                            .on_submit(|s: &mut AppState, _| {
                                if !s.demo_mode {
                                    s.trigger_gateway_log_load(None);
                                }
                            })
                            .build(k),
                    ),
                )
                .child(
                    Button::new("Search")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| {
                            if !s.demo_mode {
                                s.trigger_gateway_log_load(None);
                            }
                        })
                        .build(k),
                ),
        );

    let mut list = col().w_full().gap(2.0).child(filters);
    if s.settings.log_loading && s.settings.log_rows.is_empty() {
        list = list.child(skeleton::gateway_log_rows(6, k));
    } else if s.settings.log_rows.is_empty() {
        list = list.child(
            text("No gateway log entries match.")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
        );
    } else {
        let q = s.settings.log_text.text.trim().to_ascii_lowercase();
        for row_item in &s.settings.log_rows {
            if !s.settings.log_platform.is_empty() && row_item.platform != s.settings.log_platform {
                continue;
            }
            if !q.is_empty() && !row_item.text.to_ascii_lowercase().contains(&q) {
                continue;
            }
            let selected =
                s.settings.log_selected_key.as_deref() == Some(row_item.key.as_str());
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

            let mut source = row().center_y().gap(8.0).min_w(0.0);
            if let Some(mark) = icons::source_mark(s, &row_item.platform, 14.0, k) {
                source = source.child(mark);
            } else {
                source = source.child(
                    Badge::new(&row_item.platform)
                        .variant(BadgeVariant::Subtle)
                        .build(k),
                );
            }

            source = source
                .child(text(chan).font(k.ty.small_medium).color(k.c.text_muted).min_w(0.0).truncate())
                .child(text(who).font(k.ty.small).color(k.c.text_base).min_w(0.0).truncate());
            let mut details = row().center_y().gap(8.0).grow(1.0).child(
                text(format_datetime(row_item.at))
                    .font(k.ty.small)
                    .color(k.c.text_faint)
                    .grow(1.0),
            );
            if let Some(out) = &row_item.outcome {
                details = details.child(Badge::new(out).variant(BadgeVariant::Subtle).build(k));
            }
            let hdr = row()
                .w_full()
                .center_y()
                .gap(6.0)
                .flex_wrap()
                .child(source)
                .child(details);

            let body = |shown: &str| {
                text(shown)
                    .font(k.ty.text_small)
                    .color(k.c.text_base)
                    .wrap()
            };
            let content = col()
                .grow(1.0)
                .min_w(0.0)
                .min_h(44.0)
                .gap(4.0)
                .role("button")
                .label(format!("{who} in {chan}"))
                .focusable(true)
                .expanded(selected)
                .on_press(move |s: &mut AppState| {
                    if s.settings.log_selected_key.as_deref() == Some(key_toggle.as_str()) {
                        s.settings.log_selected_key = None;
                    } else {
                        s.settings.log_selected_key = Some(key_toggle.clone());
                    }
                })
                .child(hdr)
                .child(if selected {
                    body(&row_item.text)
                } else {
                    // Blank lines would use up the few lines a folded row gets.
                    let lines: Vec<&str> = row_item
                        .text
                        .lines()
                        .filter(|l| !l.trim().is_empty())
                        .collect();
                    body(&lines.join("\n")).max_lines(4)
                });

            let mut item = row()
                .w_full()
                .gap(8.0)
                .px(8.0)
                .py(8.0)
                .radius(6.0)
                .fill(if selected {
                    k.c.layer_03
                } else {
                    Color::TRANSPARENT
                })
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                .child(content);
            if let Some(sid) = &row_item.session {
                let open_sid = sid.clone();
                item = item.child(
                    IconButton::new(&icons::MESSAGE_SQUARE)
                        .label("Open chat")
                        .variant(IconButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .side(44.0)
                        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                            s.open_session(open_sid.clone(), tx);
                        })
                        .build(k),
                );
            }
            list = list.child(item);
        }

        if let Some(before) = s.settings.log_before {
            list = list.child(
                row().pt(6.0).child(
                    Button::new("Load older")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.trigger_gateway_log_load(Some(before)))
                        .build(k),
                ),
            );
        }
    }

    list
}
