use crate::icons;
use crate::state::{ActiveRoute, AppState, short_model_name};
use crate::theme::NakoColors;
use rune::{El, FileDialogOptions, TextEdit, col, el, icon, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, Placement, TextArea, TextInput};

pub fn view(s: &AppState, k: &Kit, c: &NakoColors, layer: &mut Vec<El>) -> El {
    let running = s.current.as_ref().is_some_and(|cur| cur.running);
    let has_text = !s.composer.text.trim().is_empty() || !s.attachments.is_empty();
    let offline = !s.connected && !s.demo_mode;

    // Slash command popup if composer starts with `/` and has no whitespace yet.
    let slash_prefix = s
        .composer
        .text
        .strip_prefix('/')
        .filter(|rest| !rest.contains(char::is_whitespace));

    let mut slash_menu_el = None;
    if let Some(prefix) = slash_prefix {
        let low = prefix.to_ascii_lowercase();
        let matching: Vec<_> = s
            .commands
            .iter()
            .filter(|cmd| low.is_empty() || cmd.name.to_ascii_lowercase().contains(&low))
            .take(6)
            .collect();
        if !matching.is_empty() {
            let mut menu = col()
                .key("slash-menu")
                .w_full()
                .max_w(780.0)
                .gap(2.0)
                .padding(6.0)
                .radius(12.0)
                .fill(c.popover)
                .border(1.0, c.border_strong);
            for cmd in matching {
                let fill_text = format!("/{} ", cmd.name);
                menu = menu.child(
                    row()
                        .role("button")
                        .label(format!("/{}", cmd.name))
                        .focusable(true)
                        .w_full()
                        .center_y()
                        .gap(10.0)
                        .px(8.0)
                        .py(6.0)
                        .radius(7.0)
                        .hover_fill(c.hover)
                        .on_press(move |s: &mut AppState| {
                            s.composer = TextEdit::new(fill_text.clone());
                        })
                        .child(
                            text(format!("/{}", cmd.name))
                                .font(k.ty.mono)
                                .color(c.primary),
                        )
                        .child(
                            text(&cmd.description)
                                .font(k.ty.small)
                                .color(c.muted_fg)
                                .grow(1.0)
                                .truncate(),
                        ),
                );
            }
            slash_menu_el = Some(menu);
        }
    }

    // Attachments strip above the input.
    let mut attach_row = None;
    if !s.attachments.is_empty() {
        let mut strip = row().w_full().flex_wrap().gap(6.0).px(10.0).pt(6.0);
        for (idx, item) in s.attachments.iter().enumerate() {
            strip = strip.child(
                row()
                    .key(format!("att-{idx}"))
                    .center_y()
                    .gap(6.0)
                    .px(8.0)
                    .py(4.0)
                    .radius(8.0)
                    .fill(c.secondary)
                    .border(1.0, c.border)
                    .child(icon(&icons::PAPERCLIP, 12.0).color(c.muted_fg))
                    .child(text(&item.name).font(k.ty.small).color(c.fg))
                    .child(
                        el().role("button")
                            .label(format!("Remove {}", item.name))
                            .size(16.0, 16.0)
                            .radius(4.0)
                            .center()
                            .hover_fill(c.hover)
                            .on_press(move |s: &mut AppState| s.remove_attachment(idx))
                            .child(icon(&icons::CLOSE, 10.0).color(c.muted_fg)),
                    ),
            );
        }
        attach_row = Some(strip);
    }

    // Multi-line composer input (Enter submits, Shift+Enter adds newline).
    let placeholder = if offline {
        "Nako is offline..."
    } else if running {
        "Send a follow-up to steer Nako..."
    } else {
        "Message Nako..."
    };

    let editor = TextArea::new(&s.composer)
        .placeholder(placeholder)
        .label("Message composer")
        .plain()
        .auto_grow(2, 8)
        .max_height(180.0)
        .on_edit(|s: &mut AppState| &mut s.composer)
        .on_submit(|s: &mut AppState, tx| s.send_composer(tx))
        .build(k);

    // Bottom toolbar: Attach + Model/Effort/Speed picker on left, Stop + Send on right.
    let attach_btn = IconButton::new(&icons::PAPERCLIP)
        .variant(IconButtonVariant::Ghost)
        .label("Attach files")
        .on_press_tx(|_: &mut AppState, tx| {
            tx.open_files(FileDialogOptions::default(), |s: &mut AppState, res, _| {
                if let Ok(Some(paths)) = res {
                    s.add_attachments(&paths);
                }
            });
        })
        .build(k);

    let model_btn = model_trigger(s, k, c, layer);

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
                .fill(c.secondary)
                .border(1.0, c.border_strong)
                .hover_fill(c.destructive.alpha(0.2))
                .on_press(|s: &mut AppState| s.stop_turn())
                .child(icon(&icons::STOP_SQUARE, 12.0).color(c.fg)),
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
        .fill(if send_enabled { c.primary } else { c.secondary })
        .hover_fill(if send_enabled {
            c.primary.alpha(0.88)
        } else {
            c.secondary
        })
        .on_press_tx(move |s: &mut AppState, tx| {
            if send_enabled {
                s.send_composer(tx);
            }
        })
        .child(icon(&icons::ARROW_UP, 15.0).color(if send_enabled {
            c.primary_fg
        } else {
            c.faint_fg
        }));
    right_btns = right_btns.child(send_btn);

    let controls_row = row()
        .w_full()
        .center_y()
        .gap(6.0)
        .px(6.0)
        .py(4.0)
        .child(attach_btn)
        .child(model_btn)
        .child(el().grow(1.0))
        .child(right_btns);

    let mut pill = col()
        .key("composer-pill")
        .w_full()
        .max_w(780.0)
        .gap(2.0)
        .padding(6.0)
        .radius(20.0)
        .fill(c.card)
        .border(1.0, c.border_strong);

    if let Some(strip) = attach_row {
        pill = pill.child(strip);
    }
    pill = pill
        .child(el().w_full().px(6.0).child(editor))
        .child(controls_row);

    let mut dock = col()
        .key("composer-dock")
        .w_full()
        .items_center()
        .gap(6.0)
        .px(16.0)
        .py(12.0);
    if let Some(menu) = slash_menu_el {
        dock = dock.child(menu);
    }
    dock.child(pill)
}

fn model_trigger(s: &AppState, k: &Kit, c: &NakoColors, layer: &mut Vec<El>) -> El {
    let label = s.active_model_label();
    let trigger = row()
        .key("model-picker-trigger")
        .role("button")
        .label("Choose model")
        .focusable(true)
        .center_y()
        .gap(5.0)
        .px(10.0)
        .py(5.0)
        .radius(999.0)
        .hover_fill(c.hover)
        .on_press(|s: &mut AppState| {
            s.model_picker_open = !s.model_picker_open;
        })
        .child(text(label).font(k.ty.small_medium).color(c.muted_fg))
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(c.faint_fg));

    if s.model_picker_open {
        let mut pop = col()
            .key("model-picker-popover")
            .w(290.0)
            .max_h(360.0)
            .gap(8.0)
            .padding(10.0)
            .radius(12.0)
            .fill(c.popover)
            .border(1.0, c.border_strong)
            .child(
                TextInput::new(&s.model_filter)
                    .width(None)
                    .placeholder("Filter models...")
                    .label("Filter models")
                    .on_edit(|s: &mut AppState| &mut s.model_filter)
                    .build(k),
            );

        let filter = s.model_filter.text.trim().to_ascii_lowercase();
        let choice = s.active_model_choice();

        if let Some(mc) = choice {
            let mut list = col()
                .w_full()
                .max_h(220.0)
                .gap(4.0)
                .scroll(rune::ScrollSpec::default());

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
                for model_name in matching {
                    let is_active = mc.model == *model_name && mc.provider == prov.provider;
                    let p = prov.provider.clone();
                    let m = model_name.clone();
                    list = list.child(
                        row()
                            .role("button")
                            .label(model_name)
                            .focusable(true)
                            .w_full()
                            .center_y()
                            .px(8.0)
                            .py(6.0)
                            .radius(6.0)
                            .fill(if is_active {
                                c.primary_soft
                            } else {
                                rune::Color::TRANSPARENT
                            })
                            .hover_fill(c.hover)
                            .on_press(move |s: &mut AppState| s.pick_model(p.clone(), m.clone()))
                            .child(
                                text(short_model_name(model_name))
                                    .font(k.ty.text_small)
                                    .color(if is_active { c.primary } else { c.fg })
                                    .grow(1.0)
                                    .truncate(),
                            ),
                    );
                }
            }
            pop = pop.child(list);

            if let Some(ref efforts) = mc.efforts
                && !efforts.is_empty()
            {
                let cur_eff = mc.effort.as_deref().unwrap_or("");
                let mut erow = row()
                    .w_full()
                    .flex_wrap()
                    .gap(4.0)
                    .pt(6.0)
                    .border_sides([1.0, 0.0, 0.0, 0.0], c.border);
                erow = erow.child(text("Effort").font(k.ty.small).color(c.faint_fg).pr(4.0));
                for eff in efforts {
                    let active = cur_eff == eff;
                    let e_val = eff.clone();
                    erow = erow.child(
                        el().role("button")
                            .label(format!("Effort {eff}"))
                            .px(7.0)
                            .py(3.0)
                            .radius(6.0)
                            .fill(if active { c.primary_soft } else { c.secondary })
                            .hover_fill(c.hover)
                            .on_press(move |s: &mut AppState| s.pick_effort(e_val.clone()))
                            .child(text(eff).font(k.ty.small).color(if active {
                                c.primary
                            } else {
                                c.muted_fg
                            })),
                    );
                }
                pop = pop.child(erow);
            }

            if let Some(ref speeds) = mc.speeds
                && !speeds.is_empty()
            {
                let cur_spd = mc.speed.as_deref().unwrap_or("");
                let mut srow = row().w_full().flex_wrap().gap(4.0);
                srow = srow.child(text("Speed").font(k.ty.small).color(c.faint_fg).pr(4.0));
                for spd in speeds {
                    let active = cur_spd == spd;
                    let sp_val = spd.clone();
                    srow = srow.child(
                        el().role("button")
                            .label(format!("Speed {spd}"))
                            .px(7.0)
                            .py(3.0)
                            .radius(6.0)
                            .fill(if active { c.primary_soft } else { c.secondary })
                            .hover_fill(c.hover)
                            .on_press(move |s: &mut AppState| s.pick_speed(sp_val.clone()))
                            .child(text(spd).font(k.ty.small).color(if active {
                                c.primary
                            } else {
                                c.muted_fg
                            })),
                    );
                }
                pop = pop.child(srow);
            }
        } else {
            pop = pop.child(
                text(match s.route {
                    ActiveRoute::Chat(_) => "Loading models...",
                    ActiveRoute::NewChat => "No model catalog loaded yet.",
                })
                .font(k.ty.text_small)
                .color(c.muted_fg),
            );
        }

        layer.push(rune_kit::popover::anchored(
            k,
            pop,
            "model-picker-trigger",
            Placement::TopStart,
            6.0,
        ));
    }

    trigger
}
