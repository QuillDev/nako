use crate::icons;
use crate::state::AppState;
use crate::theme::NakoColors;
use rune::{El, ScrollSpec, SurfaceFit, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, Dialog, Kit, Spinner, TextInput};

pub fn build_dialogs(s: &AppState, k: &Kit, c: &NakoColors, layer: &mut Vec<El>) {
    // 1. Chat search dialog (Ctrl/Cmd+K)
    if s.search_open {
        let mut results = col()
            .w_full()
            .max_h(320.0)
            .gap(4.0)
            .scroll(ScrollSpec::default());

        if s.search_loading {
            results = results.child(
                row()
                    .center_y()
                    .gap(8.0)
                    .padding(10.0)
                    .child(Spinner::new().build(k))
                    .child(text("Searching...").font(k.ty.text_small).color(c.muted_fg)),
            );
        } else if s.search_hits.is_empty() && s.search_input.text.trim().len() >= 2 {
            results = results.child(
                el().padding(10.0).child(
                    text("No matching chats")
                        .font(k.ty.text_small)
                        .color(c.muted_fg),
                ),
            );
        } else {
            for hit in &s.search_hits {
                let id = hit.id.clone();
                results = results.child(
                    col()
                        .key(format!("sr-{}", hit.id))
                        .role("button")
                        .label(&hit.title)
                        .focusable(true)
                        .w_full()
                        .gap(2.0)
                        .px(10.0)
                        .py(8.0)
                        .radius(8.0)
                        .hover_fill(c.hover)
                        .on_press_tx(move |s: &mut AppState, tx| {
                            s.search_open = false;
                            s.open_session(id.clone(), tx);
                        })
                        .child(text(&hit.title).font(k.ty.ui_medium).color(c.fg).truncate())
                        .child(
                            text(&hit.snippet)
                                .font(k.ty.small)
                                .color(c.muted_fg)
                                .truncate(),
                        ),
                );
            }
        }

        let content = col()
            .w_full()
            .gap(10.0)
            .child(
                TextInput::new(&s.search_input)
                    .width(None)
                    .placeholder("Search chats and messages...")
                    .label("Search chats")
                    .on_edit(|s: &mut AppState| &mut s.search_input)
                    .on_change(|s: &mut AppState, _| s.trigger_search())
                    .on_submit(|s: &mut AppState, _| s.trigger_search())
                    .build(k),
            )
            .child(results);

        Dialog::new("search-dialog", "Search chats")
            .open(true)
            .width(500.0)
            .fit()
            .child(content)
            .on_close(|s: &mut AppState| s.search_open = false)
            .build(k, layer);
    }

    // 2. Rename chat dialog
    if s.rename_target.is_some() {
        let body = TextInput::new(&s.rename_input)
            .width(None)
            .placeholder("Chat title")
            .label("Chat title")
            .on_edit(|s: &mut AppState| &mut s.rename_input)
            .on_submit(|s: &mut AppState, _| s.commit_rename())
            .build(k);

        let footer = row()
            .w_full()
            .justify_end()
            .gap(8.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.rename_target = None)
                    .build(k),
            )
            .child(
                Button::new("Save")
                    .variant(ButtonVariant::Submit)
                    .on_press(|s: &mut AppState| s.commit_rename())
                    .build(k),
            );

        Dialog::new("rename-dialog", "Rename chat")
            .open(true)
            .width(380.0)
            .fit()
            .child(body)
            .footer(footer)
            .on_close(|s: &mut AppState| s.rename_target = None)
            .build(k, layer);
    }

    // 3. Fullscreen image lightbox
    if let Some(ref url) = s.lightbox_url
        && let Some(img) = s.fetched_images.get(url)
    {
        let backdrop = col()
            .key("image-lightbox")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .center()
            .padding(32.0)
            .fill(crate::theme::rgb(0x000000).alpha(0.84))
            .on_press(|s: &mut AppState| s.lightbox_url = None)
            .child(
                col()
                    .w_full()
                    .h_full()
                    .max_w(960.0)
                    .max_h(720.0)
                    .gap(8.0)
                    .child(
                        row().w_full().justify_end().child(
                            el().role("button")
                                .label("Close preview")
                                .size(32.0, 32.0)
                                .radius(16.0)
                                .center()
                                .fill(c.card)
                                .on_press(|s: &mut AppState| s.lightbox_url = None)
                                .child(icon(&icons::CLOSE, 14.0).color(c.fg)),
                        ),
                    )
                    .child(
                        el().grow(1.0)
                            .w_full()
                            .radius(12.0)
                            .clip_rounded(12.0)
                            .pixels_fit(img.pixels(), SurfaceFit::Fit),
                    ),
            );
        layer.push(backdrop);
    }
}
