use crate::backend::BackendCmd;
use crate::icons;
use crate::model::{DocContentResponse, DocSummary};
use crate::state::AppState;
use crate::theme::NakoColors;
use crate::ui::{needs_custom_window_controls, window_controls};
use rune::{Color, Cx, El, ScrollSpec, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit,
    Markdown, Spinner, TextInput, scroll_bar,
};
use std::collections::BTreeMap;

pub fn view(s: &AppState, k: &Kit, c: &NakoColors, cx: &mut Cx<AppState>) -> El {
    let insets = cx.chrome_insets();
    let mut top = row()
        .key("docs-header")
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
        .child(icon(&icons::DOCS, 16.0).color(c.primary))
        .child(
            text("Docs")
                .font(k.ty.body_medium)
                .color(c.fg)
                .grow(1.0)
                .truncate(),
        )
        .child(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::Ghost)
                .label("Refresh docs")
                .on_press(|s: &mut AppState| {
                    s.docs.loading_list = true;
                    s.send_cmd(BackendCmd::LoadDocsList);
                })
                .build(k),
        );

    if let Some(controls) = window_controls(c, needs_custom_window_controls()) {
        top = top.child(controls);
    }

    let split = row()
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(docs_rail(s, k, c))
        .child(docs_reader(s, k, c));

    col()
        .key("docs-view")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h_full()
        .fill(c.bg)
        .child(top)
        .child(split)
}

fn docs_rail(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let search = el().w_full().px(10.0).py(8.0).child(
        TextInput::new(&s.docs.search_input)
            .width(None)
            .placeholder("Search docs...")
            .label("Search docs")
            .on_edit(|s: &mut AppState| &mut s.docs.search_input)
            .on_change(|s: &mut AppState, _| {
                let q = s.docs.search_input.text.trim().to_owned();
                if q.len() >= 2 {
                    if !s.demo_mode {
                        s.docs.searching = true;
                        s.send_cmd(BackendCmd::SearchDocs { query: q });
                    }
                } else {
                    s.docs.search_hits.clear();
                    s.docs.searching = false;
                }
            })
            .on_submit(|s: &mut AppState, _| {
                let q = s.docs.search_input.text.trim().to_owned();
                if q.len() >= 2 && !s.demo_mode {
                    s.docs.searching = true;
                    s.send_cmd(BackendCmd::SearchDocs { query: q });
                }
            })
            .build(k)
            .key("docs-search-input"),
    );

    let mut list = col().w_full().gap(4.0).px(8.0).pb(12.0);
    let q = s.docs.search_input.text.trim();

    if s.docs.searching {
        list = list.child(
            row()
                .center_y()
                .gap(8.0)
                .padding(8.0)
                .child(Spinner::new().build(k))
                .child(text("Searching...").font(k.ty.small).color(c.muted_fg)),
        );
    } else if q.len() >= 2 && !s.demo_mode {
        if s.docs.search_hits.is_empty() {
            list = list.child(
                el().padding(8.0).child(
                    text("No matching docs")
                        .font(k.ty.small)
                        .color(c.muted_fg),
                ),
            );
        } else {
            for hit in &s.docs.search_hits {
                let doc_id = hit.doc_id.clone();
                let tab = (!hit.tab.is_empty()).then(|| hit.tab.clone());
                let active = s.docs.active_doc_id.as_deref() == Some(hit.doc_id.as_str());
                list = list.child(
                    col()
                        .key(format!("dhit-{}-{}", hit.doc_id, hit.location))
                        .role("button")
                        .label(&hit.name)
                        .focusable(true)
                        .w_full()
                        .gap(2.0)
                        .px(8.0)
                        .py(7.0)
                        .radius(7.0)
                        .fill(if active {
                            c.accent_surface
                        } else {
                            Color::TRANSPARENT
                        })
                        .hover_fill(c.hover)
                        .on_press(move |s: &mut AppState| {
                            s.docs.active_doc_id = Some(doc_id.clone());
                            s.docs.loading_doc = true;
                            s.send_cmd(BackendCmd::LoadDocItem {
                                id: doc_id.clone(),
                                tab: tab.clone(),
                            });
                        })
                        .child(text(&hit.name).font(k.ty.ui_medium).color(c.fg).truncate())
                        .child(
                            text(&hit.snippet)
                                .font(k.ty.small)
                                .color(c.muted_fg)
                                .truncate(),
                        ),
                );
            }
        }
    } else if s.docs.loading_list && s.docs.list.is_none() {
        list = list.child(
            row()
                .center_y()
                .gap(8.0)
                .padding(8.0)
                .child(Spinner::new().build(k))
                .child(text("Loading docs...").font(k.ty.small).color(c.muted_fg)),
        );
    } else if let Some(ref resp) = s.docs.list {
        if !resp.sync_error.is_empty() {
            list = list.child(
                el().px(8.0)
                    .py(6.0)
                    .radius(6.0)
                    .fill(c.destructive.alpha(0.14))
                    .child(
                        text(&resp.sync_error)
                            .font(k.ty.small)
                            .color(c.destructive)
                            .wrap(),
                    ),
            );
        }
        let low = q.to_ascii_lowercase();
        let mut by_folder: BTreeMap<&str, Vec<&DocSummary>> = BTreeMap::new();
        for doc in &resp.docs {
            if !low.is_empty()
                && !doc.name.to_ascii_lowercase().contains(&low)
                && !doc.folder_path.to_ascii_lowercase().contains(&low)
            {
                continue;
            }
            let folder = if doc.folder_path.trim().is_empty() {
                "Root"
            } else {
                doc.folder_path.as_str()
            };
            by_folder.entry(folder).or_default().push(doc);
        }

        if by_folder.is_empty() {
            list = list.child(
                el().padding(8.0).child(
                    text("No synced docs found.")
                        .font(k.ty.small)
                        .color(c.muted_fg),
                ),
            );
        } else {
            for (folder, docs) in by_folder {
                let folded = s.docs.folded_folders.contains(folder);
                let fkey = folder.to_owned();
                list = list.child(
                    row()
                        .key(format!("dfolder-{folder}"))
                        .role("button")
                        .label(format!("Folder {folder}"))
                        .focusable(true)
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .px(6.0)
                        .py(5.0)
                        .radius(6.0)
                        .hover_fill(c.hover)
                        .on_press(move |s: &mut AppState| {
                            if !s.docs.folded_folders.remove(&fkey) {
                                s.docs.folded_folders.insert(fkey.clone());
                            }
                        })
                        .child(
                            icon(
                                if folded {
                                    &icons::CHEVRON_RIGHT
                                } else {
                                    &icons::CHEVRON_DOWN
                                },
                                11.0,
                            )
                            .color(c.faint_fg),
                        )
                        .child(icon(&icons::FOLDER, 12.0).color(c.muted_fg))
                        .child(
                            text(folder)
                                .font(k.ty.small_medium)
                                .color(c.muted_fg)
                                .grow(1.0)
                                .truncate(),
                        ),
                );
                if !folded {
                    for doc in docs {
                        let active = s.docs.active_doc_id.as_deref() == Some(doc.doc_id.as_str());
                        let id = doc.doc_id.clone();
                        list = list.child(
                            row()
                                .key(format!("doc-{}", doc.doc_id))
                                .role("button")
                                .label(&doc.name)
                                .focusable(true)
                                .w_full()
                                .center_y()
                                .gap(6.0)
                                .pl(22.0)
                                .pr(8.0)
                                .py(6.0)
                                .radius(6.0)
                                .fill(if active {
                                    c.accent_surface
                                } else {
                                    Color::TRANSPARENT
                                })
                                .hover_fill(c.hover)
                                .on_press(move |s: &mut AppState| {
                                    s.docs.active_doc_id = Some(id.clone());
                                    if !s.demo_mode {
                                        s.docs.loading_doc = true;
                                        s.send_cmd(BackendCmd::LoadDocItem {
                                            id: id.clone(),
                                            tab: None,
                                        });
                                    }
                                })
                                .child(icon(&icons::FILE_TEXT, 12.0).color(c.faint_fg))
                                .child(
                                    text(&doc.name)
                                        .font(k.ty.ui)
                                        .color(if active { c.fg } else { c.fg.alpha(0.86) })
                                        .grow(1.0)
                                        .truncate(),
                                ),
                        );
                    }
                }
            }
        }
    }

    let viewport = col()
        .key("docs-rail-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(list);

    let scroller = scroll_bar(k, "docs-rail-area", "docs-rail-scroll", viewport)
        .grow(1.0)
        .min_h(0.0)
        .w_full();

    col()
        .key("docs-rail")
        .w(280.0)
        .h_full()
        .min_h(0.0)
        .fill(c.card)
        .border_sides([0.0, 1.0, 0.0, 0.0], c.border)
        .child(search)
        .child(scroller)
}

fn docs_reader(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut inner = col().w_full().max_w(820.0).gap(14.0).px(24.0).py(20.0);

    if s.docs.loading_doc {
        inner = inner.child(
            row()
                .center_y()
                .gap(8.0)
                .child(Spinner::new().build(k))
                .child(text("Loading document...").font(k.ty.text_small).color(c.muted_fg)),
        );
    } else if let Some(ref content) = s.docs.content {
        inner = render_doc_content(inner, content, k, c);
    } else {
        inner = inner.child(
            col()
                .w_full()
                .py(48.0)
                .center()
                .gap(8.0)
                .child(icon(&icons::DOCS, 28.0).color(c.faint_fg))
                .child(
                    text("Select a document from the list to read it.")
                        .font(k.ty.text_small)
                        .color(c.muted_fg),
                ),
        );
    }

    let viewport = col()
        .key("docs-reader-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .items_center()
        .scroll(ScrollSpec::default())
        .child(inner);

    scroll_bar(k, "docs-reader-area", "docs-reader-scroll", viewport)
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h_full()
}

fn render_doc_content(mut col_el: El, content: &DocContentResponse, k: &Kit, c: &NakoColors) -> El {
    let mut meta = row().w_full().flex_wrap().center_y().gap(8.0);
    if !content.doc.folder_path.is_empty() {
        meta = meta.child(
            Badge::new(&content.doc.folder_path)
                .variant(BadgeVariant::Subtle)
                .build(k),
        );
    }
    if !content.doc.doc_type.is_empty() {
        meta = meta.child(
            Badge::new(&content.doc.doc_type)
                .variant(BadgeVariant::Subtle)
                .build(k),
        );
    }
    if !content.doc.modified_time.is_empty() {
        meta = meta.child(
            text(format!("Updated {}", content.doc.modified_time))
                .font(k.ty.small)
                .color(c.faint_fg),
        );
    }
    for remote in &content.doc.remotes {
        let url = remote.url.clone();
        meta = meta.child(
            Button::new(&remote.label)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press_tx(move |_: &mut AppState, tx| {
                    let _ = tx.open_url(&url);
                })
                .build(k),
        );
    }

    col_el = col_el
        .child(text(&content.doc.name).font(k.ty.body_medium).color(c.fg).wrap())
        .child(meta);

    // Sheet tabs if present
    if let Some(ref tabs) = content.tabs
        && !tabs.is_empty()
    {
        let mut tab_bar = row().w_full().flex_wrap().gap(6.0);
        for tab in tabs {
            let active = content.active_tab.as_deref() == Some(tab.title.as_str());
            let doc_id = content.doc.doc_id.clone();
            let title = tab.title.clone();
            tab_bar = tab_bar.child(
                Button::new(&tab.title)
                    .variant(if active {
                        ButtonVariant::Submit
                    } else {
                        ButtonVariant::Neutral
                    })
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.docs.loading_doc = true;
                        s.send_cmd(BackendCmd::LoadDocItem {
                            id: doc_id.clone(),
                            tab: Some(title.clone()),
                        });
                    })
                    .build(k),
            );
        }
        col_el = col_el.child(tab_bar);
    }

    // Markdown body
    if let Some(ref md) = content.markdown
        && !md.trim().is_empty()
    {
        col_el = col_el.child(
            Markdown::new(md)
                .selectable(true)
                .on_link_tx(|_: &mut AppState, url, tx| {
                    let _ = tx.open_url(url);
                })
                .build(k)
                .key(format!("doc-md-{}", content.doc.doc_id)),
        );
    } else if let Some(ref rows) = content.rows {
        let mut table = col()
            .w_full()
            .gap(2.0)
            .padding(10.0)
            .radius(8.0)
            .fill(c.card)
            .border(1.0, c.border);
        for (idx, r) in rows.iter().take(120).enumerate() {
            table = table.child(
                text(r.join("  |  "))
                    .font(if idx == 0 { k.ty.small_medium } else { k.ty.mono })
                    .color(if idx == 0 { c.fg } else { c.muted_fg })
                    .wrap()
                    .selectable(true),
            );
        }
        if content.truncated.unwrap_or(false) {
            table = table.child(
                text("(table truncated)")
                    .font(k.ty.small)
                    .color(c.faint_fg),
            );
        }
        col_el = col_el.child(table);
    } else if let Some(ref plain) = content.text {
        col_el = col_el.child(
            text(plain)
                .font(k.ty.body)
                .color(c.fg)
                .wrap()
                .selectable(true),
        );
    } else if let Some(ref slides) = content.slides {
        for slide in slides {
            col_el = col_el.child(
                col()
                    .w_full()
                    .gap(6.0)
                    .padding(12.0)
                    .radius(8.0)
                    .fill(c.card)
                    .border(1.0, c.border)
                    .child(
                        text(format!("Slide {}: {}", slide.index + 1, slide.title))
                            .font(k.ty.ui_medium)
                            .color(c.fg),
                    )
                    .child(text(&slide.notes).font(k.ty.text_small).color(c.muted_fg).wrap()),
            );
        }
    }

    col_el
}
