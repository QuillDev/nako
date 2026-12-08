use crate::backend::BackendCmd;
use crate::icons;
use crate::model::{DocContentResponse, DocSummary};
use crate::state::AppState;
use crate::ui::{is_phone, page_header, page_header_with_back};
use rune::{Color, Cx, El, Icon, ScrollSpec, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, Collapsible, ControlSize, IconButton,
    IconButtonVariant, Kit, Markdown, SegmentedControl, Spinner, TextInput, scroll_bar,
};
use std::collections::BTreeMap;

fn doc_type_icon(doc_type: &str) -> &'static Icon {
    match doc_type {
        "sheet" | "csv" => &icons::TABLE_2,
        "slides" => &icons::PRESENTATION,
        _ => &icons::FILE_TEXT,
    }
}

pub fn view(s: &AppState, k: &Kit, cx: &mut Cx<AppState>) -> El {
    let phone = is_phone(cx);
    let safe = cx.safe_area();
    let has_active_doc = s.docs.active_doc_id.is_some();
    let mut trailing = Vec::new();

    if !phone
        && let Some(ref list) = s.docs.list
        && list.initialized
    {
        let failing = !list.healthy;
        let sync_label = if failing {
            "sync failing".to_owned()
        } else if let Some(ref at) = list.synced_at {
            format!("synced {}", at.get(..10).unwrap_or(at))
        } else {
            String::new()
        };
        if !sync_label.is_empty() {
            trailing.push(
                row()
                    .key("docs-sync-chip")
                    .center_y()
                    .gap(6.0)
                    .px(6.0)
                    .child(
                        el().size(6.0, 6.0).radius(3.0).fill(if failing {
                            k.c.danger.icon
                        } else {
                            k.c.success.icon
                        }),
                    )
                    .child(text(sync_label).font(k.ty.small).color(k.c.text_muted)),
            );
        }
    }

    if !phone {
        trailing.push(
            IconButton::new(&icons::PANEL_LEFT)
                .variant(IconButtonVariant::Ghost)
                .pressed(s.docs.rail_open)
                .label(if s.docs.rail_open {
                    "Hide docs list"
                } else {
                    "Show docs list"
                })
                .on_press(|s: &mut AppState| s.docs.rail_open = !s.docs.rail_open)
                .build(k)
                .key("docs-rail-toggle"),
        );
    }

    trailing.push(
        IconButton::new(&icons::REFRESH)
            .variant(IconButtonVariant::Ghost)
            .label("Refresh docs")
            .on_press(|s: &mut AppState| {
                s.docs.loading_list = true;
                s.send_cmd(BackendCmd::LoadDocsList);
            })
            .build(k)
            .key("docs-refresh-btn"),
    );

    let active_title = s
        .docs
        .content
        .as_ref()
        .map(|c| c.doc.name.as_str())
        .or_else(|| {
            let id = s.docs.active_doc_id.as_deref()?;
            s.docs
                .list
                .as_ref()?
                .docs
                .iter()
                .find(|d| d.doc_id == id)
                .map(|d| d.name.as_str())
        })
        .unwrap_or("Docs");

    let top = if phone && has_active_doc {
        page_header_with_back(
            "docs-header",
            active_title,
            s,
            k,
            cx,
            Some(|s: &mut AppState| s.docs.active_doc_id = None),
            trailing,
        )
    } else {
        page_header("docs-header", "Docs", s, k, cx, trailing)
    };

    let body = if phone {
        if has_active_doc {
            docs_reader(s, k, false, true, safe[2])
        } else {
            docs_rail(s, k, true, safe[2])
        }
    } else {
        let mut split = row().grow(1.0).min_h(0.0).w_full();
        if s.docs.rail_open {
            split = split.child(docs_rail(s, k, false, safe[2]));
        }
        split.child(docs_reader(s, k, s.docs.rail_open, false, safe[2]))
    };

    col()
        .key("docs-view")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top)
        .child(body)
}

fn docs_rail(s: &AppState, k: &Kit, phone: bool, safe_bottom: f32) -> El {
    let search = el().w_full().px(12.0).pt(4.0).pb(8.0).child(
        TextInput::new(&s.docs.search_input)
            .width(None)
            .placeholder("Search docs")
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

    let mut list = col().w_full().gap(4.0).px(8.0).pb(16.0 + safe_bottom);
    let q = s.docs.search_input.text.trim();

    if s.docs.searching {
        list = list.child(
            row()
                .center_y()
                .gap(8.0)
                .padding(8.0)
                .child(Spinner::new().size(14.0).build(k))
                .child(text("Searching...").font(k.ty.small).color(k.c.text_muted)),
        );
    } else if q.len() >= 2 && !s.demo_mode {
        if s.docs.search_hits.is_empty() {
            list = list.child(
                el().padding(8.0).child(
                    text("No matching docs.")
                        .font(k.ty.small)
                        .color(k.c.text_muted),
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
                        .py(6.0)
                        .radius(6.0)
                        .fill(if active {
                            k.c.layer_03
                        } else {
                            Color::TRANSPARENT
                        })
                        .hover_fill(k.c.hover)
                        .on_press(move |s: &mut AppState| {
                            s.docs.active_doc_id = Some(doc_id.clone());
                            s.docs.loading_doc = true;
                            s.send_cmd(BackendCmd::LoadDocItem {
                                id: doc_id.clone(),
                                tab: tab.clone(),
                            });
                        })
                        .child(
                            text(&hit.name)
                                .font(k.ty.ui_medium)
                                .color(k.c.text_base)
                                .truncate(),
                        )
                        .child(
                            text(&hit.snippet)
                                .font(k.ty.small)
                                .color(k.c.text_muted)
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
                .child(Spinner::new().size(14.0).build(k))
                .child(text("Loading docs...").font(k.ty.small).color(k.c.text_muted)),
        );
    } else if let Some(ref resp) = s.docs.list {
        if !resp.sync_error.is_empty() {
            list = list.child(
                el().px(8.0)
                    .py(6.0)
                    .radius(6.0)
                    .fill(k.c.danger.bg)
                    .child(
                        text(&resp.sync_error)
                            .font(k.ty.small)
                            .color(k.c.danger.fg)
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
                        .color(k.c.text_muted),
                ),
            );
        } else {
            for (folder, docs) in by_folder {
                let open = !s.docs.folded_folders.contains(folder);
                let fkey = folder.to_owned();
                let folder_name = folder.to_owned();
                let muted = k.c.text_muted;

                let mut items = col().w_full().gap(2.0);
                for doc in docs {
                    let active = s.docs.active_doc_id.as_deref() == Some(doc.doc_id.as_str());
                    let id = doc.doc_id.clone();
                    items = items.child(
                        row()
                            .key(format!("doc-{}", doc.doc_id))
                            .role("button")
                            .label(&doc.name)
                            .focusable(true)
                            .w_full()
                            .center_y()
                            .gap(8.0)
                            .px(8.0)
                            .py(6.0)
                            .radius(6.0)
                            .fill(if active {
                                k.c.layer_03
                            } else {
                                Color::TRANSPARENT
                            })
                            .hover_fill(k.c.hover)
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
                            .child(icon(doc_type_icon(&doc.doc_type), 14.0).color(k.c.icon_muted))
                            .child(
                                text(&doc.name)
                                    .font(k.ty.ui)
                                    .color(if active {
                                        k.c.text_base
                                    } else {
                                        k.c.text_base.alpha(0.88)
                                    })
                                    .grow(1.0)
                                    .truncate(),
                            ),
                    );
                }

                list = list.child(
                    Collapsible::new(folder, open)
                        .ghost()
                        .control_size(ControlSize::Small)
                        .arrow_always()
                        .title_with(move |font, _| {
                            text(folder_name).font(font).color(muted).truncate()
                        })
                        .on_toggle(move |s: &mut AppState| {
                            if !s.docs.folded_folders.remove(&fkey) {
                                s.docs.folded_folders.insert(fkey.clone());
                            }
                        })
                        .child(items)
                        .build(k)
                        .key(format!("dfolder-{folder}")),
                );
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

    // Flat transparent rail matching portal/web (border sits on the reader pane's left side).
    let rail = col()
        .key("docs-rail")
        .min_h(0.0)
        .child(search)
        .child(scroller);
    if phone {
        rail.grow(1.0).w_full()
    } else {
        rail.w(288.0).h_full()
    }
}

fn docs_reader(
    s: &AppState,
    k: &Kit,
    rail_open: bool,
    phone: bool,
    safe_bottom: f32,
) -> El {
    let pad_x = if phone { 16.0 } else { 28.0 };
    let mut inner = col()
        .w_full()
        .max_w(820.0)
        .gap(14.0)
        .px(pad_x)
        .pt(16.0)
        .pb(16.0 + safe_bottom);

    if s.docs.loading_doc {
        inner = inner.child(
            row()
                .center_y()
                .gap(8.0)
                .child(Spinner::new().size(14.0).build(k))
                .child(
                    text("Loading document...")
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                ),
        );
    } else if let Some(ref content) = s.docs.content {
        inner = render_doc_content(inner, content, k);
    } else {
        inner = inner.child(
            col()
                .w_full()
                .py(48.0)
                .center()
                .gap(8.0)
                .child(icon(&icons::LIBRARY, 24.0).color(k.c.icon_faint))
                .child(
                    text("Select a document from the list to read it.")
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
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

    let mut pane = scroll_bar(k, "docs-reader-area", "docs-reader-scroll", viewport)
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h_full();

    if rail_open {
        pane = pane.border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_base);
    }
    pane
}

fn render_doc_content(mut col_el: El, content: &DocContentResponse, k: &Kit) -> El {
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
                .color(k.c.text_faint),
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
        .child(
            text(&content.doc.name)
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .wrap(),
        )
        .child(meta);

    if let Some(ref tabs) = content.tabs
        && !tabs.is_empty()
    {
        let labels: Vec<String> = tabs.iter().map(|t| t.title.clone()).collect();
        let active_idx = content
            .active_tab
            .as_deref()
            .and_then(|at| tabs.iter().position(|t| t.title == at))
            .or(Some(0));
        let doc_id = content.doc.doc_id.clone();
        let tab_titles = labels.clone();
        col_el = col_el.child(
            SegmentedControl::new(&labels, active_idx)
                .as_tabs()
                .fit()
                .on_pick(move |s: &mut AppState, idx, _| {
                    if let Some(title) = tab_titles.get(idx) {
                        s.docs.loading_doc = true;
                        s.send_cmd(BackendCmd::LoadDocItem {
                            id: doc_id.clone(),
                            tab: Some(title.clone()),
                        });
                    }
                })
                .build(k),
        );
    }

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
            .gap(4.0)
            .py(6.0);
        for (idx, r) in rows.iter().take(120).enumerate() {
            table = table.child(
                el().w_full()
                    .py(4.0)
                    .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                    .child(
                        text(r.join("  |  "))
                            .font(if idx == 0 {
                                k.ty.small_medium
                            } else {
                                k.ty.mono
                            })
                            .color(if idx == 0 {
                                k.c.text_base
                            } else {
                                k.c.text_muted
                            })
                            .wrap()
                            .selectable(true),
                    ),
            );
        }
        if content.truncated.unwrap_or(false) {
            table = table.child(
                text("(table truncated)")
                    .font(k.ty.small)
                    .color(k.c.text_faint),
            );
        }
        col_el = col_el.child(table);
    } else if let Some(ref plain) = content.text {
        col_el = col_el.child(
            text(plain)
                .font(k.ty.body)
                .color(k.c.text_base)
                .wrap()
                .selectable(true),
        );
    } else if let Some(ref slides) = content.slides {
        for slide in slides {
            col_el = col_el.child(
                col()
                    .w_full()
                    .gap(6.0)
                    .py(10.0)
                    .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                    .child(
                        text(format!("Slide {}: {}", slide.index + 1, slide.title))
                            .font(k.ty.ui_medium)
                            .color(k.c.text_base),
                    )
                    .child(
                        text(&slide.notes)
                            .font(k.ty.text_small)
                            .color(k.c.text_muted)
                            .wrap(),
                    ),
            );
        }
    }

    col_el
}
