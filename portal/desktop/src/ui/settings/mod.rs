mod integrations;
mod models;
pub use models::presets_list;
mod modules;
pub use modules::module_dialog;
mod observability;

use crate::backend::BackendCmd;
use crate::config::ThemePref;
use crate::icons;
use crate::state::{AppState, SettingsPage};
use crate::theme::accent_soft;
use crate::ui::{is_phone, page_header, page_header_with_back, skeleton};
use rune::{Color, Cx, El, Icon, ScrollSpec, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit,
    SegmentedControl, TextInput, scroll_bar,
};
#[cfg(not(target_arch = "wasm32"))]
use rune_kit::Switch;

const NAV_GROUPS: &[(&str, &[(SettingsPage, &Icon)])] = &[
    (
        "App",
        &[
            (SettingsPage::General, &icons::SLIDERS_HORIZONTAL),
            (SettingsPage::Notifications, &icons::BELL),
            (SettingsPage::Account, &icons::USER),
        ],
    ),
    (
        "Nako",
        &[
            (SettingsPage::Models, &icons::SPARKLES),
            (SettingsPage::Errors, &icons::CIRCLE_ALERT),
            (SettingsPage::Performance, &icons::GAUGE),
            (SettingsPage::Usage, &icons::CHART_LINE),
            (SettingsPage::Logs, &icons::SCROLL_TEXT),
            (SettingsPage::Providers, &icons::PLUG),
            (SettingsPage::Secrets, &icons::KEY_ROUND),
            (SettingsPage::Mcp, &icons::BLOCKS),
            (SettingsPage::Modules, &icons::PUZZLE),
        ],
    ),
    (
        "Machines",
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
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let phone = is_phone(cx);
    let safe = cx.safe_area();
    let show_detail = !phone || s.settings_mobile_detail;

    let mut trailing = Vec::new();
    if show_detail {
        if phone && page == SettingsPage::Desktops {
            trailing.push(
                IconButton::new(&icons::PLUS)
                    .variant(IconButtonVariant::Ghost)
                    .label("New desktop")
                    .on_press(|s: &mut AppState| s.open_create_desktop())
                    .build(k)
                    .key("desktops-new-btn-mobile"),
            );
        }
        trailing.push(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::Ghost)
                .label("Refresh settings page")
                .on_press(move |s: &mut AppState| s.load_settings_page(page))
                .build(k)
                .key("settings-refresh-btn"),
        );
    }

    let top = if phone && s.settings_mobile_detail {
        page_header_with_back(
            "settings-header",
            page.label(),
            s,
            k,
            cx,
            Some(|s: &mut AppState| s.settings_mobile_detail = false),
            trailing,
        )
    } else {
        page_header("settings-header", "Settings", s, k, cx, trailing)
    };

    if phone && !s.settings_mobile_detail {
        return col()
            .key("settings-view")
            .grow(1.0)
            .min_w(0.0)
            .min_h(0.0)
            .w_full()
            .h_full()
            .fill(k.c.bg_base)
            .child(top)
            .child(nav_rail(s, page, k, true, safe[2]));
    }

    let pad_x = if phone { 16.0 } else { 24.0 };
    let mut content_col = col()
        .w_full()
        .gap(10.0)
        .px(pad_x)
        .pt(8.0)
        .pb(28.0 + safe[2]);
    if page != SettingsPage::Logs {
        content_col = content_col.max_w(576.0);
    }

    if !phone {
        if page == SettingsPage::Desktops {
            content_col = content_col.child(
                row()
                    .w_full()
                    .center_y()
                    .justify_between()
                    .pb(6.0)
                    .child(
                        text(page.label())
                            .font(k.ty.body_medium)
                            .color(k.c.text_base),
                    )
                    .child(
                        Button::new("New")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .leading(icon(&icons::PLUS, 13.0).color(k.c.icon_base))
                            .on_press(|s: &mut AppState| s.open_create_desktop())
                            .build(k)
                            .key("desktops-new-btn"),
                    ),
            );
        } else {
            content_col = content_col.child(
                text(page.label())
                    .font(k.ty.body_medium)
                    .color(k.c.text_base)
                    .pb(6.0),
            );
        }
    }

    if let Some(ref err) = s.banner_error {
        content_col = content_col.child(
            row()
                .key("settings-banner-error")
                .w_full()
                .center_y()
                .gap(8.0)
                .px(12.0)
                .py(8.0)
                .radius(8.0)
                .fill(k.c.danger.bg)
                .border(1.0, k.c.danger.border)
                .child(
                    text(err)
                        .font(k.ty.text_small)
                        .color(k.c.danger.fg)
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
                .key("settings-notice")
                .w_full()
                .center_y()
                .gap(8.0)
                .px(12.0)
                .py(8.0)
                .radius(8.0)
                .fill(accent_soft(k))
                .border(1.0, k.c.bg_accent.alpha(0.35))
                .child(
                    text(notice)
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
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
        SettingsPage::General => general_page(s, k),
        SettingsPage::Notifications => notifications_page(s, k),
        SettingsPage::Account => account_page(s, k),
        SettingsPage::Models => models::view(s, k, layer),
        SettingsPage::Errors => observability::errors_page(s, k),
        SettingsPage::Performance => observability::performance_page(s, k),
        SettingsPage::Usage => observability::usage_page(s, k),
        SettingsPage::Logs => observability::logs_page(s, k),
        SettingsPage::Providers => integrations::providers_page(s, k),
        SettingsPage::Secrets => integrations::secrets_page(s, k),
        SettingsPage::Mcp => integrations::mcp_page(s, k),
        SettingsPage::Modules => modules::modules_page(s, k),
        SettingsPage::Desktops => integrations::desktops_page(s, k),
        SettingsPage::Environments => integrations::environments_page(s, k),
    };
    content_col = content_col.child(page_body.key(format!("settings-page-{}", page.label())));

    let viewport = col()
        .key("settings-body-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(content_col);

    let mut scroller = scroll_bar(k, "settings-body-area", "settings-body-scroll", viewport)
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h_full();
    if !phone {
        scroller = scroller.border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_base);
    }

    let body = if phone {
        scroller
    } else {
        row()
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(nav_rail(s, page, k, false, safe[2]))
            .child(scroller)
    };

    col()
        .key("settings-view")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top)
        .child(body)
}

fn nav_rail(
    s: &AppState,
    active_page: SettingsPage,
    k: &Kit,
    phone: bool,
    safe_bottom: f32,
) -> El {
    let show_envs = s
        .me
        .as_ref()
        .and_then(|m| m.environments)
        .unwrap_or(true);
    let mut rail = col().w_full().gap(2.0).px(8.0).pt(4.0).pb(24.0 + safe_bottom);

    for &(group_label, items) in NAV_GROUPS {
        rail = rail.child(
            text(group_label)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .px(8.0)
                .pt(10.0)
                .pb(3.0),
        );
        for &(page, glyph) in items {
            if page == SettingsPage::Environments && !show_envs {
                continue;
            }
            let active = !phone && page == active_page;
            let mut item_row = row()
                .key(format!("snav-{page:?}"))
                .role("button")
                .label(page.label())
                .focusable(true)
                .w_full()
                .center_y()
                .gap(10.0)
                .px(8.0)
                .py(if phone { 10.0 } else { 7.0 })
                .radius(6.0)
                .fill(if active {
                    k.c.layer_03
                } else {
                    Color::TRANSPARENT
                })
                .hover_fill(k.c.hover)
                .on_press_tx(move |s: &mut AppState, tx| s.open_settings(page, tx))
                .child(
                    icon(glyph, 15.0).color(if active {
                        k.c.text_base
                    } else {
                        k.c.icon_muted
                    }),
                )
                .child(
                    text(page.label())
                        .font(k.ty.ui)
                        .color(if active {
                            k.c.text_base
                        } else {
                            k.c.text_muted
                        })
                        .grow(1.0)
                        .truncate(),
                );
            if phone {
                item_row = item_row.child(icon(&icons::CHEVRON_RIGHT, 14.0).color(k.c.icon_faint));
            }
            rail = rail.child(item_row);
        }
    }

    let viewport = col()
        .key("settings-nav-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(rail);

    // Transparent flat nav rail matching portal/web SettingsMenu (divider is on content section).
    let nav = col()
        .key("settings-nav")
        .min_h(0.0)
        .child(viewport);
    if phone {
        nav.grow(1.0).w_full()
    } else {
        nav.w(208.0).h_full()
    }
}

/// Quiet flat section label matching `portal/web/src/components/portal/settings.tsx`.
pub(super) fn section_heading(title: &str, k: &Kit) -> El {
    text(title)
        .font(k.ty.small)
        .color(k.c.text_muted)
        .pt(14.0)
        .pb(2.0)
}

/// Flat label-left, control-right row (`min-h-9`), matching `Row` in `portal/web`.
pub(super) fn setting_row(label: &str, k: &Kit, control: El) -> El {
    row()
        .w_full()
        .min_h(36.0)
        .center_y()
        .justify_between()
        .gap(16.0)
        .child(text(label).font(k.ty.ui).color(k.c.text_base))
        .child(control)
}

pub(super) fn kv_row(label: &str, value: impl Into<String>, k: &Kit) -> El {
    row()
        .w_full()
        .min_h(32.0)
        .center_y()
        .justify_between()
        .gap(12.0)
        .child(text(label).font(k.ty.text_small).color(k.c.text_muted))
        .child(text(value.into()).font(k.ty.mono).color(k.c.text_base).truncate())
}

fn general_page(s: &AppState, k: &Kit) -> El {
    let theme_idx = match s.config.theme {
        ThemePref::System => 0,
        ThemePref::Light => 1,
        ThemePref::Dark => 2,
    };
    let theme_seg = SegmentedControl::new(&["system", "light", "dark"], Some(theme_idx))
        .label("Theme")
        .fit()
        .on_pick(|s: &mut AppState, i, _| {
            let pref = match i {
                1 => ThemePref::Light,
                2 => ThemePref::Dark,
                _ => ThemePref::System,
            };
            s.set_theme(pref);
        })
        .build(k);

    let name_control = row()
        .center_y()
        .gap(6.0)
        .child(
            el().w(180.0).child(
                TextInput::new(&s.settings.name_input)
                    .width(None)
                    .placeholder("for the greeting")
                    .label("Your name")
                    .on_edit(|s: &mut AppState| &mut s.settings.name_input)
                    .on_submit(|s: &mut AppState, _| {
                        let name = s.settings.name_input.text.trim().to_owned();
                        if !name.is_empty() {
                            if s.demo_mode {
                                if let Some(ref mut me) = s.me {
                                    me.name = Some(name);
                                }
                                s.settings.notice = Some("Saved".to_owned());
                            } else {
                                s.send_cmd(BackendCmd::SetName { name });
                            }
                        }
                    })
                    .build(k)
                    .key("settings-name-input"),
            ),
        )
        .child(
            Button::new("Save")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    let name = s.settings.name_input.text.trim().to_owned();
                    if !name.is_empty() {
                        if s.demo_mode {
                            if let Some(ref mut me) = s.me {
                                me.name = Some(name);
                            }
                            s.settings.notice = Some("Saved".to_owned());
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

    let conn_status = if s.connected && s.linked {
        "connected"
    } else if s.connected {
        "linking..."
    } else {
        "offline"
    };

    col()
        .w_full()
        .gap(6.0)
        .child(setting_row("Theme", k, theme_seg))
        .child(setting_row("Your name", k, name_control))
        .child(section_heading("Server & client", k))
        .child(kv_row("Portal server", s.origin_str(), k))
        .child(kv_row("Nako build", build, k))
        .child(kv_row("Connection", conn_status, k))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .pt(6.0)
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
        )
}

#[cfg(target_arch = "wasm32")]
fn notifications_page(_: &AppState, k: &Kit) -> El {
    use crate::web_push::{PushState, push_state};
    let status = |label: &str| text(label).font(k.ty.text_small).color(k.c.text_muted);
    let control = match push_state() {
        PushState::On => status("On"),
        PushState::Blocked => status("Blocked in your browser"),
        PushState::Unsupported => status("Not available in this browser"),
        PushState::Off => Button::new("Turn on")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState| s.send_cmd(BackendCmd::EnablePush))
            .build(k),
    };
    col()
        .w_full()
        .child(setting_row("Notifications", k, control))
}

#[cfg(not(target_arch = "wasm32"))]
fn notifications_page(s: &AppState, k: &Kit) -> El {
    let (label, about) = if cfg!(target_os = "android") {
        (
            "Notifications",
            "Alerts when a chat finishes or needs you, and an alarm when something can't wait.",
        )
    } else {
        (
            "Desktop alerts",
            "Show OS alerts when a turn finishes or needs approval while unfocused.",
        )
    };
    let toggle = Switch::new(s.config.notifications)
        .label(label)
        .hide_label()
        .on_toggle(|s: &mut AppState| s.set_notifications(!s.config.notifications))
        .build(k);

    let base = col()
        .w_full()
        .gap(8.0)
        .child(setting_row(label, k, toggle))
        .child(
            text(about)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap(),
        );

    #[cfg(target_os = "android")]
    let base = if s.config.notifications {
        base.child(
            row().pt(6.0).child(
                Button::new("Test alarm")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| s.send_cmd(BackendCmd::TestWake))
                    .build(k),
            ),
        )
    } else {
        base
    };

    #[cfg(not(target_os = "android"))]
    let base = base.child(
        row().pt(6.0).child(
            Button::new("Send test notification")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    let note = rune_notify::Notification::new("nako-test", "Nako Desktop")
                        .body("Native notifications are working.")
                        .sound(true);
                    if rune_notify::post(&note) {
                        s.settings.notice = Some("Test notification sent".to_owned());
                    } else {
                        s.banner_error = Some("Desktop notification was not delivered".to_owned());
                    }
                })
                .build(k),
        ),
    );

    base
}

fn account_page(s: &AppState, k: &Kit) -> El {
    let browser_url = format!("{}/#/settings/account", s.origin_str());

    let mut list = col().w_full().gap(4.0);
    if !s.settings.passkeys_loaded && !s.demo_mode {
        list = list.child(skeleton::list_rows(2, false, k));
    } else if s.settings.passkeys.is_empty() {
        list = list.child(
            text("No passkeys registered.")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
        );
    } else {
        for pk in &s.settings.passkeys {
            let pid = pk.id.clone();
            let is_current = pk.current.unwrap_or(false);
            let mut left = row()
                .center_y()
                .gap(8.0)
                .grow(1.0)
                .min_w(0.0)
                .child(icon(&icons::KEY_ROUND, 14.0).color(k.c.icon_muted))
                .child(text(&pk.label).font(k.ty.ui).color(k.c.text_base).truncate());
            if is_current {
                left = left.child(
                    Badge::new("this device")
                        .variant(BadgeVariant::Subtle)
                        .build(k),
                );
            }
            let mut item = row()
                .w_full()
                .min_h(36.0)
                .center_y()
                .gap(8.0)
                .child(left);
            if !is_current {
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
            }
            list = list.child(item);
        }
    }

    col()
        .w_full()
        .gap(6.0)
        .child(text("Session").font(k.ty.small).color(k.c.text_muted))
        .child(setting_row(
            "Sign out of this device",
            k,
            Button::new("Sign out")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| s.sign_out())
                .build(k),
        ))
        .child(section_heading("Passkeys", k))
        .child(
            row().w_full().justify_end().child(
                Button::new("Add passkey")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press_tx(move |_: &mut AppState, tx| {
                        let _ = tx.open_url(&browser_url);
                    })
                    .build(k),
            ),
        )
        .child(list)
}
