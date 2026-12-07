mod chat;
mod composer;
mod connect;
mod dialogs;
mod docs;
mod settings;
mod sidebar;

use crate::icons;
use crate::state::{ActiveRoute, AppState, Screen, SettingsPage};
use crate::theme::{NakoColors, nako_kit};
use rune::{Cx, El, Key, KeyEvent, SurfaceFit, Tx, col, el, icon, row, text};
use rune_kit::Kit;

pub fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    let dark = s.is_dark(cx.system_dark());
    let (kit, colors) = nako_kit(dark);
    let mut layer = Vec::new();

    let body = match s.screen {
        Screen::Connect => connect::connect_screen(s, &kit, &colors, cx),
        Screen::SignIn => connect::signin_screen(s, &kit, &colors, cx),
        Screen::Main => main_shell(s, &kit, &colors, cx, &mut layer),
    };

    dialogs::build_dialogs(s, &kit, &colors, &mut layer);

    let root = col()
        .key("nako-root")
        .w_full()
        .h_full()
        .fill(colors.bg)
        .on_key_preview(handle_global_keys)
        .child(body);

    rune_kit::root(root, layer)
}

pub fn handle_global_keys(s: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let cmd_char = match &ev.key {
        Key::Command(c) => Some(c.to_ascii_lowercase()),
        Key::Text(ch) if ev.mods.primary() => ch.chars().next().map(|c| c.to_ascii_lowercase()),
        _ => None,
    };
    if let Some(ch) = cmd_char {
        match ch {
            'k' if s.screen == Screen::Main => {
                if s.search_open {
                    s.search_open = false;
                } else {
                    s.open_search();
                }
                return true;
            }
            'b' if s.screen == Screen::Main => {
                s.toggle_sidebar();
                return true;
            }
            'n' if s.screen == Screen::Main => {
                s.open_new_chat(tx);
                return true;
            }
            'f' if s.screen == Screen::Main && matches!(s.route, ActiveRoute::Chat(_)) => {
                s.chat_find_open = !s.chat_find_open;
                s.chat_find_idx = 0;
                if s.chat_find_open {
                    tx.focus_when_shown("chat-find-input", true);
                }
                return true;
            }
            ',' if s.screen == Screen::Main => {
                s.open_settings(SettingsPage::General, tx);
                return true;
            }
            _ => {}
        }
    }
    if ev.key == Key::Escape {
        if s.lightbox_url.is_some() {
            s.lightbox_url = None;
            return true;
        }
        if s.process_log.is_some() {
            s.process_log = None;
            return true;
        }
        if s.settings.editing_preset.is_some() {
            s.settings.editing_preset = None;
            return true;
        }
        if s.settings.new_secret_open {
            s.settings.new_secret_open = false;
            return true;
        }
        if s.model_confirm.is_some() {
            s.model_confirm = None;
            return true;
        }
        if s.group_picker_session.is_some() {
            s.group_picker_session = None;
            return true;
        }
        if s.group_rename_id.is_some() {
            s.group_rename_id = None;
            return true;
        }
        if s.search_open {
            s.search_open = false;
            return true;
        }
        if s.rename_target.is_some() {
            s.rename_target = None;
            return true;
        }
        if s.chat_find_open {
            s.chat_find_open = false;
            return true;
        }
        if s.model_picker_open
            || s.effort_popover_open
            || s.speed_popover_open
            || s.processes_open
            || s.actions_menu_session.is_some()
            || s.group_menu_id.is_some()
            || s.settings.default_model_picker_open
            || s.settings.slack_judge_picker_open
        {
            s.close_popovers();
            return true;
        }
    }
    false
}

fn main_shell(
    s: &AppState,
    k: &Kit,
    c: &NakoColors,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let mut split = row().key("main-shell").w_full().h_full().min_h(0.0);

    if s.sidebar_open {
        split = split.child(sidebar::view(s, k, c, cx));
    }

    let right_pane = match s.route {
        ActiveRoute::Settings(page) => settings::view(s, page, k, c, cx, layer),
        ActiveRoute::Docs => docs::view(s, k, c, cx),
        ActiveRoute::NewChat | ActiveRoute::Chat(_) => {
            let main_col = col()
                .key("main-column")
                .grow(1.0)
                .min_w(0.0)
                .min_h(0.0)
                .h_full()
                .fill(c.bg)
                .on_drop_hover(|s: &mut AppState, hovering, _| {
                    s.drop_hover = hovering;
                })
                .on_drop_files(|s: &mut AppState, paths, _| {
                    s.drop_hover = false;
                    s.add_attachments(paths);
                })
                .child(chat::header(s, k, c, cx, layer))
                .child(chat::body(s, k, c, layer))
                .child(composer::view(s, k, c, layer));

            let mut content = el()
                .grow(1.0)
                .min_w(0.0)
                .min_h(0.0)
                .h_full()
                .child(main_col);

            if s.drop_hover {
                let overlay = col()
                    .key("drop-overlay")
                    .absolute(0.0, 0.0)
                    .w_full()
                    .h_full()
                    .center()
                    .padding(16.0)
                    .fill(c.bg.alpha(0.86))
                    .child(
                        col()
                            .w_full()
                            .h_full()
                            .center()
                            .gap(8.0)
                            .radius(14.0)
                            .border(1.5, c.primary.alpha(0.6))
                            .child(icon(&icons::PAPERCLIP, 24.0).color(c.primary))
                            .child(
                                text("Drop files to attach")
                                    .font(k.ty.body_medium)
                                    .color(c.fg),
                            ),
                    );
                content = content.child(overlay);
            }
            content
        }
    };

    split.child(right_pane)
}

pub fn avatar_el(s: &AppState, size: f32) -> El {
    el().size(size, size)
        .radius(size * 0.25)
        .clip_rounded(size * 0.25)
        .pixels_fit(s.avatar_image.pixels(), SurfaceFit::Fit)
}

/// Thin 10px Windows/Linux caption buttons for frameless windows (hidden on macOS native chrome).
pub fn window_controls(c: &NakoColors, show_controls: bool) -> Option<El> {
    if !show_controls {
        return None;
    }
    let btn = |key: &'static str, glyph: &'static rune::Icon, label: &'static str, danger: bool| {
        let hover_fill = if danger {
            crate::theme::rgb(0xe81123)
        } else {
            c.hover
        };
        el().key(key)
            .role("button")
            .label(label)
            .focusable(true)
            .size(34.0, 28.0)
            .radius(6.0)
            .center()
            .hover_fill(hover_fill)
            .child(icon(glyph, 10.0).color(c.muted_fg))
    };

    Some(
        row()
            .key("window-controls")
            .center_y()
            .gap(2.0)
            .child(
                btn("win-min", &icons::WIN_MINIMIZE, "Minimize", false)
                    .on_press_tx(|_: &mut AppState, tx| tx.minimize()),
            )
            .child(
                btn("win-max", &icons::WIN_MAXIMIZE, "Maximize", false)
                    .on_press_tx(|_: &mut AppState, tx| tx.toggle_maximized()),
            )
            .child(
                btn("win-close", &icons::WIN_CLOSE, "Close", true)
                    .on_press_tx(|_: &mut AppState, tx| tx.close_window()),
            ),
    )
}

pub fn needs_custom_window_controls() -> bool {
    !cfg!(target_os = "macos")
}
