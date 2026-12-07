mod integrations;
mod models;
mod observability;

use crate::backend::BackendCmd;
use crate::config::ThemePref;
use crate::icons;
use crate::state::{AppState, SettingsPage};
use crate::theme::NakoColors;
use crate::ui::{needs_custom_window_controls, window_controls};
use rune::{Color, Cx, El, Icon, ScrollSpec, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit,
    Switch, TextInput, scroll_bar,
};

const NAV_GROUPS: &[(&str, &[(SettingsPage, &Icon)])] = &[
    (
        "App",
        &[
            (SettingsPage::General, &icons::SLIDERS),
            (SettingsPage::Notifications, &icons::BELL),
            (SettingsPage::Account, &icons::USER),
        ],
    ),
    (
        "Nako",
        &[
            (SettingsPage::Models, &icons::SPARKLES),
            (SettingsPage::Providers, &icons::PLUG),
            (SettingsPage::Secrets, &icons::KEY),
            (SettingsPage::Mcp, &icons::BLOCKS),
        ],
    ),
    (
        "Activity",
        &[
            (SettingsPage::Errors, &icons::ALERT),
            (SettingsPage::Performance, &icons::GAUGE),
            (SettingsPage::Usage, &icons::CHART),
            (SettingsPage::Logs, &icons::SCROLL),
        ],
    ),
    (
        "Workspace",
        &[
            (SettingsPage::Desktops, &icons::MONITOR),
            (SettingsPage::Environments, &icons::BOXES),
        ],
    ),
];

pub fn view(
    s: &AppState,
    page: SettingsPage,
    k: &Kit,
    c: &NakoColors,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let insets = cx.chrome_insets();
    let mut top = row()
        .key("settings-header")
        .w_full()
        .h(insets.height.max(46.0))
        .px(12.0)
        .center_y()
        .gap(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], c.border)
        .window_drag();

    if !s.sidebar_open && insets.leading > 0.0 {
        top = top.child(el().w(insets.leading));
    }
    if !s.sidebar_open {
        top = top.child(
            IconButton::new(&icons::SIDEBAR_LEFT)
                .variant(IconButtonVariant::Ghost)
                .label("Show chats")
                .on_press(|s: &mut AppState| s.toggle_sidebar())
                .build(k),
        );
    }

    top = top
        .child(
            IconButton::new(&icons::ARROW_LEFT)
                .variant(IconButtonVariant::Ghost)
                .label("Back to chat")
                .on_press_tx(|s: &mut AppState, tx| s.back_from_page(tx))
                .build(k),
        )
        .child(icon(&icons::SETTINGS, 16.0).color(c.primary))
        .child(
            text(format!("Settings · {}", page.label()))
                .font(k.ty.body_medium)
                .color(c.fg)
                .grow(1.0)
                .truncate(),
        )
        .child(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::Ghost)
                .label("Refresh settings page")
                .on_press(move |s: &mut AppState| s.load_settings_page(page))
                .build(k),
        );

    if let Some(controls) = window_controls(c, needs_custom_window_controls()) {
        top = top.child(controls);
    }

    let mut content_col = col().w_full().max_w(820.0).gap(16.0).px(24.0).py(20.0);

    if let Some(ref err) = s.banner_error {
        content_col = content_col.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .px(12.0)
                .py(8.0)
                .radius(8.0)
                .fill(c.destructive.alpha(0.14))
                .border(1.0, c.destructive.alpha(0.35))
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

    if let Some(ref notice) = s.settings.notice {
        content_col = content_col.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .px(12.0)
                .py(8.0)
                .radius(8.0)
                .fill(c.primary_soft)
                .border(1.0, c.primary.alpha(0.35))
                .child(
                    text(notice)
                        .font(k.ty.text_small)
                        .color(c.fg)
                        .grow(1.0)
                        .wrap(),
                )
                .child(
                    IconButton::new(&icons::CLOSE)
                        .variant(IconButtonVariant::Ghost)
                        .label("Dismiss notice")
                        .on_press(|s: &mut AppState| s.settings.notice = None)
                        .build(k),
                ),
        );
    }

    let page_body = match page {
        SettingsPage::General => general_page(s, k, c),
        SettingsPage::Notifications => notifications_page(s, k, c),
        SettingsPage::Account => account_page(s, k, c),
        SettingsPage::Models => models::view(s, k, c, layer),
        SettingsPage::Errors => observability::errors_page(s, k, c),
        SettingsPage::Performance => observability::performance_page(s, k, c),
        SettingsPage::Usage => observability::usage_page(s, k, c),
        SettingsPage::Logs => observability::logs_page(s, k, c),
        SettingsPage::Providers => integrations::providers_page(s, k, c),
        SettingsPage::Secrets => integrations::secrets_page(s, k, c),
        SettingsPage::Mcp => integrations::mcp_page(s, k, c),
        SettingsPage::Desktops => integrations::desktops_page(s, k, c),
        SettingsPage::Environments => integrations::environments_page(s, k, c),
    };
    content_col = content_col.child(page_body);

    let viewport = col()
        .key("settings-body-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .items_center()
        .scroll(ScrollSpec::default())
        .child(content_col);

    let scroller = scroll_bar(k, "settings-body-area", "settings-body-scroll", viewport)
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h_full();

    let split = row()
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(nav_rail(s, page, k, c))
        .child(scroller);

    col()
        .key("settings-view")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h_full()
        .fill(c.bg)
        .child(top)
        .child(split)
}

fn nav_rail(s: &AppState, active_page: SettingsPage, k: &Kit, c: &NakoColors) -> El {
    let show_envs = s
        .me
        .as_ref()
        .and_then(|m| m.environments)
        .unwrap_or(true);
    let mut rail = col().w_full().gap(4.0).px(10.0).py(12.0);

    for &(group_label, items) in NAV_GROUPS {
        rail = rail.child(
            text(group_label)
                .font(k.ty.small_medium)
                .color(c.faint_fg)
                .px(8.0)
                .pt(8.0)
                .pb(2.0),
        );
        for &(page, glyph) in items {
            if page == SettingsPage::Environments && !show_envs {
                continue;
            }
            let active = page == active_page;
            rail = rail.child(
                row()
                    .key(format!("snav-{page:?}"))
                    .role("button")
                    .label(page.label())
                    .focusable(true)
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .px(8.0)
                    .py(7.0)
                    .radius(7.0)
                    .fill(if active {
                        c.accent_surface
                    } else {
                        Color::TRANSPARENT
                    })
                    .hover_fill(c.hover)
                    .on_press_tx(move |s: &mut AppState, tx| s.open_settings(page, tx))
                    .child(icon(glyph, 14.0).color(if active { c.primary } else { c.muted_fg }))
                    .child(
                        text(page.label())
                            .font(if active { k.ty.ui_medium } else { k.ty.ui })
                            .color(if active { c.fg } else { c.fg.alpha(0.86) })
                            .grow(1.0)
                            .truncate(),
                    ),
            );
        }
    }

    let viewport = col()
        .key("settings-nav-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(rail);

    col()
        .key("settings-nav")
        .w(212.0)
        .h_full()
        .min_h(0.0)
        .fill(c.card)
        .border_sides([0.0, 1.0, 0.0, 0.0], c.border)
        .child(viewport)
}

pub(super) fn section_card(title: &str, k: &Kit, c: &NakoColors, body: El) -> El {
    col()
        .w_full()
        .gap(10.0)
        .padding(16.0)
        .radius(12.0)
        .fill(c.card)
        .border(1.0, c.border)
        .child(text(title).font(k.ty.ui_medium).color(c.fg))
        .child(body)
}

pub(super) fn kv_row(label: &str, value: impl Into<String>, k: &Kit, c: &NakoColors) -> El {
    row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .child(text(label).font(k.ty.text_small).color(c.muted_fg))
        .child(text(value.into()).font(k.ty.mono).color(c.fg).truncate())
}

fn general_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut theme_row = row().w_full().flex_wrap().gap(8.0);
    for (pref, label) in [
        (ThemePref::System, "System"),
        (ThemePref::Dark, "Dark"),
        (ThemePref::Light, "Light"),
    ] {
        let active = s.config.theme == pref;
        theme_row = theme_row.child(
            Button::new(label)
                .variant(if active {
                    ButtonVariant::Submit
                } else {
                    ButtonVariant::Neutral
                })
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| s.set_theme(pref))
                .build(k),
        );
    }

    let name_row = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(
            el().grow(1.0).min_w(0.0).child(
                TextInput::new(&s.settings.name_input)
                    .width(None)
                    .placeholder("Your name")
                    .label("Display name")
                    .on_edit(|s: &mut AppState| &mut s.settings.name_input)
                    .on_submit(|s: &mut AppState, _| {
                        let name = s.settings.name_input.text.trim().to_owned();
                        if !name.is_empty() {
                            s.send_cmd(BackendCmd::SetName { name });
                        }
                    })
                    .build(k)
                    .key("settings-name-input"),
            ),
        )
        .child(
            Button::new("Save")
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    let name = s.settings.name_input.text.trim().to_owned();
                    if !name.is_empty() {
                        if s.demo_mode {
                            if let Some(ref mut me) = s.me {
                                me.name = Some(name);
                            }
                            s.settings.notice = Some("Display name saved".to_owned());
                        } else {
                            s.send_cmd(BackendCmd::SetName { name });
                        }
                    }
                })
                .build(k),
        );

    let build = s
        .agent
        .as_ref()
        .map(|a| format!("{} ({})", a.version, a.build))
        .unwrap_or_else(|| "disconnected".to_owned());

    let server_body = col()
        .w_full()
        .gap(8.0)
        .child(kv_row("Portal server", s.origin_str(), k, c))
        .child(kv_row("Nako build", build, k, c))
        .child(kv_row(
            "Connection",
            if s.connected && s.linked {
                "connected"
            } else if s.connected {
                "linking..."
            } else {
                "offline"
            },
            k,
            c,
        ))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .pt(4.0)
                .child(
                    Button::new("Change server")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.change_server())
                        .build(k),
                )
                .child(
                    Button::new("Sign out")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.sign_out())
                        .build(k),
                ),
        );

    col()
        .w_full()
        .gap(14.0)
        .child(section_card("Appearance", k, c, theme_row))
        .child(section_card("Display name", k, c, name_row))
        .child(section_card("Server & client", k, c, server_body))
}

fn notifications_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let toggle_row = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .child(
            col()
                .grow(1.0)
                .gap(2.0)
                .child(
                    text("Desktop notifications")
                        .font(k.ty.ui_medium)
                        .color(c.fg),
                )
                .child(
                    text("Show OS alerts when a turn finishes or needs approval while unfocused.")
                        .font(k.ty.small)
                        .color(c.muted_fg)
                        .wrap(),
                ),
        )
        .child(
            Switch::new(s.config.notifications)
                .label("Desktop notifications")
                .hide_label()
                .on_toggle(|s: &mut AppState| s.set_notifications(!s.config.notifications))
                .build(k),
        );

    let test_row = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(
            Button::new("Send test notification")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    let note = rune_notify::Notification::new("nako-test", "Nako Desktop")
                        .body("Native Rune notifications are working.")
                        .sound(true);
                    if rune_notify::post(&note) {
                        s.settings.notice = Some("Test notification sent".to_owned());
                    } else {
                        s.banner_error = Some("Desktop notification was not delivered".to_owned());
                    }
                })
                .build(k),
        );

    col().w_full().gap(14.0).child(section_card(
        "Desktop alerts",
        k,
        c,
        col().w_full().gap(12.0).child(toggle_row).child(test_row),
    ))
}

fn account_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut list = col().w_full().gap(8.0);
    if !s.settings.passkeys_loaded && !s.demo_mode {
        list = list.child(
            text("Loading passkeys...")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else if s.settings.passkeys.is_empty() {
        list = list.child(
            text("No passkeys registered.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else {
        for pk in &s.settings.passkeys {
            let pid = pk.id.clone();
            let mut item = row()
                .w_full()
                .center_y()
                .gap(8.0)
                .px(10.0)
                .py(8.0)
                .radius(8.0)
                .fill(c.secondary)
                .child(icon(&icons::KEY, 14.0).color(c.muted_fg))
                .child(
                    text(&pk.label)
                        .font(k.ty.ui)
                        .color(c.fg)
                        .grow(1.0)
                        .truncate(),
                );
            if pk.current.unwrap_or(false) {
                item = item.child(Badge::new("current").variant(BadgeVariant::Subtle).build(k));
            }
            item = item.child(
                Button::new("Remove")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.settings.passkeys.retain(|x| x.id != pid);
                        s.send_cmd(BackendCmd::RemovePasskey { id: pid.clone() });
                    })
                    .build(k),
            );
            list = list.child(item);
        }
    }

    let browser_url = format!("{}/#/settings/account", s.origin_str());
    let actions = row()
        .w_full()
        .gap(8.0)
        .child(
            Button::new("Add passkey in browser")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press_tx(move |_: &mut AppState, tx| {
                    let _ = tx.open_url(&browser_url);
                })
                .build(k),
        )
        .child(
            Button::new("Sign out")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| s.sign_out())
                .build(k),
        );

    col().w_full().gap(14.0).child(section_card(
        "Passkeys & session",
        k,
        c,
        col().w_full().gap(12.0).child(list).child(actions),
    ))
}
