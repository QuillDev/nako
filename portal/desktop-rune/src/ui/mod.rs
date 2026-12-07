mod chat;
mod composer;
mod connect;
mod dialogs;
mod sidebar;

use crate::icons;
use crate::state::{AppState, Screen};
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

fn handle_global_keys(s: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if ev.mods.primary()
        && let Key::Text(ref ch) = ev.key
    {
        match ch.to_ascii_lowercase().as_str() {
            "k" => {
                if s.screen == Screen::Main {
                    if s.search_open {
                        s.search_open = false;
                    } else {
                        s.open_search();
                    }
                    return true;
                }
            }
            "b" => {
                if s.screen == Screen::Main {
                    s.toggle_sidebar();
                    return true;
                }
            }
            "n" if s.screen == Screen::Main => {
                s.open_new_chat(tx);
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
        if s.search_open {
            s.search_open = false;
            return true;
        }
        if s.rename_target.is_some() {
            s.rename_target = None;
            return true;
        }
        if s.model_picker_open {
            s.model_picker_open = false;
            return true;
        }
        if s.actions_menu_session.is_some() {
            s.actions_menu_session = None;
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
        .child(chat::header(s, k, c, cx))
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

    split.child(content)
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
