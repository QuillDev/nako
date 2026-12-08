mod chat;
mod composer;
mod connect;
mod dialogs;
mod docs;
mod settings;
mod sidebar;

use crate::icons;
use crate::state::{ActiveModal, ActivePopover, ActiveRoute, AppState, Screen, SettingsPage};
use rune::{Cx, El, Key, KeyEvent, SurfaceFit, Tx, col, el, icon, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, KitCx, WindowTitlebar};

pub fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    cx.with_kit(&s.kit_theme, |cx| {
        let k = cx.kit();
        let mut layer = Vec::new();

        let body = match s.screen {
            Screen::Connect => connect::connect_screen(s, &k, cx),
            Screen::SignIn => connect::signin_screen(s, &k, cx),
            Screen::Main => main_shell(s, &k, cx, &mut layer),
        };

        dialogs::build_dialogs(s, &k, cx, &mut layer);

        let root = col()
            .key("nako-root")
            .w_full()
            .h_full()
            .fill(k.c.bg_base)
            .on_key_preview(handle_global_keys)
            .child(body);

        rune_kit::root(root, layer).on_paste_content(|s: &mut AppState, content, _| {
            if s.can_paste_attachment() {
                s.handle_clipboard_paste(content);
            }
        })
    })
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
                if matches!(s.modal, ActiveModal::Search) {
                    s.close_modal();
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
        if !matches!(s.modal, ActiveModal::None) {
            if matches!(s.modal, ActiveModal::Lightbox { .. }) && s.image_zoom.owns_escape() {
                s.image_zoom.fit(tx);
                return true;
            }
            s.close_modal();
            return true;
        }
        if s.chat_find_open {
            s.chat_find_open = false;
            return true;
        }
        if !matches!(s.popover, ActivePopover::None) {
            s.close_popovers();
            return true;
        }
    }
    false
}

fn main_shell(
    s: &AppState,
    k: &Kit,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let mut split = row().key("main-shell").w_full().h_full().min_h(0.0);

    if s.sidebar_open {
        split = split.child(sidebar::view(s, k, cx, layer));
    }

    let right_pane = match s.route {
        ActiveRoute::Settings(page) => settings::view(s, page, k, cx, layer),
        ActiveRoute::Docs => docs::view(s, k, cx),
        ActiveRoute::NewChat | ActiveRoute::Chat(_) => {
            let main_col = col()
                .key("main-column")
                .grow(1.0)
                .min_w(0.0)
                .min_h(0.0)
                .h_full()
                .fill(k.c.bg_base)
                .on_drop_hover(|s: &mut AppState, hovering, _| {
                    s.drop_hover = hovering;
                })
                .on_drop_files(|s: &mut AppState, paths, _| {
                    s.drop_hover = false;
                    s.add_attachments(paths);
                })
                .child(chat::header(s, k, cx, layer))
                .child(chat::body(s, k, layer))
                .child(composer::view(s, k, layer));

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
                    .fill(k.c.bg_base.alpha(0.86))
                    .child(
                        col()
                            .w_full()
                            .h_full()
                            .center()
                            .gap(8.0)
                            .radius(14.0)
                            .border(1.5, k.c.bg_accent.alpha(0.6))
                            .child(icon(&icons::PAPERCLIP, 24.0).color(k.c.icon_accent))
                            .child(
                                text("Drop files to attach")
                                    .font(k.ty.body_medium)
                                    .color(k.c.text_base),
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

/// Borderless page header matching `PageHeader` in `portal/web/src/components/portal/header.tsx`,
/// built on `rune_kit::WindowTitlebar` so dragging and platform chrome insets are handled natively.
pub fn page_header(
    key: &'static str,
    title: impl Into<String>,
    s: &AppState,
    k: &Kit,
    cx: &Cx<AppState>,
    trailing: Vec<El>,
) -> El {
    let mut insets = cx.chrome_insets();
    if s.sidebar_open {
        // The sidebar already reserves the leading macOS traffic-light inset.
        insets.leading = 0.0;
    }

    let mut bar = WindowTitlebar::from_insets(insets)
        .key(key)
        .height(insets.height.max(46.0))
        .leading_padding(12.0)
        .trailing_padding(10.0)
        .gap(4.0)
        .fill(k.c.bg_base);

    if !s.sidebar_open {
        bar = bar.leading(
            IconButton::new(&icons::CHEVRON_RIGHT)
                .variant(IconButtonVariant::Ghost)
                .label("Show chats")
                .on_press(|s: &mut AppState| s.toggle_sidebar())
                .build(k),
        );
    }

    bar = bar.tabs(
        text(title.into())
            .font(k.ty.body_medium)
            .color(k.c.text_base)
            .px(4.0)
            .truncate(),
    );

    for item in trailing {
        bar = bar.trailing(item);
    }

    if let Some(controls) = window_controls(k, needs_custom_window_controls()) {
        bar = bar.trailing(controls);
    }

    bar.build(k)
}

/// Thin 10px Windows/Linux caption buttons for frameless windows (hidden on macOS native chrome).
pub fn window_controls(k: &Kit, show_controls: bool) -> Option<El> {
    if !show_controls {
        return None;
    }
    let btn = |key: &'static str, glyph: &'static rune::Icon, label: &'static str, danger: bool| {
        let hover_fill = if danger {
            crate::theme::rgb(0xe81123)
        } else {
            k.c.hover
        };
        el().key(key)
            .role("button")
            .label(label)
            .focusable(true)
            .size(34.0, 28.0)
            .radius(6.0)
            .center()
            .hover_fill(hover_fill)
            .child(icon(glyph, 10.0).color(k.c.icon_muted))
    };

    Some(
        row()
            .key("window-controls")
            .center_y()
            .gap(2.0)
            .pl(4.0)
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
    !cfg!(target_os = "macos") && !cfg!(target_arch = "wasm32")
}
