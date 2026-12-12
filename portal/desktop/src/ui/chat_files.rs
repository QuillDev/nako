use super::attachment_preview::Thumbnail;
use super::modal::{MODAL_PADDING, Modal};
use crate::backend::{BackendCmd, file_api_url};
use crate::icons;
use crate::model::{
    TranscriptBlock, build_transcript_blocks, chat_filename, is_image_path, previewable_file,
};
use crate::state::{ActiveModal, AppState, LightboxItem};
use rune::{Align, Cursor, Cx, El, ScrollSpec, SurfaceFit, TextEdit, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, Kit, Placement, Popover, TextInput};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

#[derive(Default)]
pub(crate) struct ChatFiles {
    outputs: Vec<LightboxItem>,
    sources: Vec<LightboxItem>,
    query: TextEdit,
    folded: [bool; 2],
    collapsed: HashMap<String, Vec<String>>,
    pub return_to_grid: bool,
    thumbnails: HashMap<String, Thumbnail>,
    pending: VecDeque<LightboxItem>,
    request: Option<Arc<()>>,
}

impl ChatFiles {
    fn all(&self) -> impl Iterator<Item = &LightboxItem> {
        self.outputs.iter().chain(&self.sources)
    }

    pub fn is_empty(&self) -> bool {
        self.outputs.is_empty() && self.sources.is_empty()
    }

    pub fn has(&self, url: &str) -> bool {
        self.all().any(|f| f.url == url)
    }

    pub fn is_thumbnail(&self, request: &Arc<()>) -> bool {
        self.request
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, request))
    }

    pub(super) fn thumbnail_target(&self) -> Option<(String, String)> {
        self.pending
            .front()
            .map(|f| (f.url.clone(), f.name.to_ascii_lowercase()))
    }
}

fn inline_key(file: &LightboxItem) -> String {
    let prefix = if is_image_path(&file.name) {
        "img"
    } else {
        "file"
    };
    format!("{prefix}-{}", file.url)
}

fn item(session: &str, path: &str, row_id: Option<i64>) -> LightboxItem {
    LightboxItem {
        url: if path.starts_with("blob:") {
            path.to_string()
        } else {
            file_api_url(session, path, row_id)
        },
        name: chat_filename(path).to_owned(),
    }
}

impl AppState {
    pub fn reset_chat_files(&mut self) {
        if matches!(self.modal, ActiveModal::ChatFiles) || self.viewed_file_url().is_some() {
            self.lightbox.reset();
            self.modal = ActiveModal::None;
        }
        self.chat_files = ChatFiles::default();
    }

    pub fn sync_chat_files(&mut self) {
        let Some(cur) = &self.current else { return };
        let mut outputs = Vec::new();
        let mut sources = Vec::new();
        let mut seen = HashSet::new();
        for block in build_transcript_blocks(&cur.messages, &[])
            .into_iter()
            .rev()
        {
            let (target, paths, row_id) = match block {
                TranscriptBlock::User { images, row_id, .. } => (&mut sources, images, row_id),
                TranscriptBlock::Assistant { files, row_id, .. } => (&mut outputs, files, row_id),
                _ => continue,
            };
            for path in paths {
                if !path.starts_with('/') && !path.starts_with("~/") {
                    continue;
                }
                let file = item(&cur.session, &path, row_id);
                if is_image_path(&file.name)
                    && !self.fetched_images.contains_key(&file.url)
                    && !self.failed_images.contains(&file.url)
                    && self.inflight_images.insert(file.url.clone())
                {
                    self.send_cmd(BackendCmd::FetchFile {
                        url: file.url.clone(),
                    });
                }
                if seen.insert(path) {
                    target.push(file);
                }
            }
        }
        self.chat_files.outputs = outputs;
        self.chat_files.sources = sources;
    }

    fn queue_thumbnail(&mut self, file: &LightboxItem) {
        let files = &mut self.chat_files;
        if !files.thumbnails.contains_key(&file.url) && !files.pending.contains(file) {
            files.pending.push_back(file.clone());
            self.next_thumbnail();
        }
    }

    // Fetch one visible document at a time. Full previews are separate, user-initiated requests.
    fn next_thumbnail(&mut self) {
        let files = &mut self.chat_files;
        if files.request.is_some() {
            return;
        }
        if let Some(file) = files.pending.front() {
            let request = Arc::new(());
            files.request = Some(request.clone());
            let url = file.url.clone();
            self.send_cmd(BackendCmd::FetchPreview {
                url,
                thumbnail: true,
                request,
            });
        }
    }

    pub(super) fn finish_thumbnail(&mut self, request: Arc<()>, url: String, thumbnail: Thumbnail) {
        if self.chat_files.is_thumbnail(&request) {
            self.chat_files.thumbnails.insert(url, thumbnail);
            self.chat_files.request = None;
            self.chat_files.pending.pop_front();
            self.next_thumbnail();
        }
    }

    pub(super) fn viewed_file_url(&self) -> Option<&str> {
        match &self.modal {
            ActiveModal::Lightbox { items, index } => items.get(*index).map(|i| i.url.as_str()),
            ActiveModal::Attachment(p) => p.url.as_deref(),
            _ => None,
        }
    }

    pub(super) fn show_in_chat(&mut self, tx: &mut Tx) {
        let Some(url) = self.viewed_file_url().map(str::to_owned) else {
            return;
        };
        self.chat_files.return_to_grid = false;
        self.close_modal();
        self.chat_files
            .collapsed
            .retain(|_, group| !group.contains(&url));
        let Some(file) = self.chat_files.all().find(|f| f.url == url) else {
            return;
        };
        let key = inline_key(file);
        tx.scroll_into_view_in("chat-scroll", &key);
        tx.focus_when_shown(key, true);
    }
}

pub(super) fn trigger(s: &AppState, k: &Kit, phone: bool) -> El {
    let mut images = s
        .chat_files
        .all()
        .filter_map(|f| s.fetched_images.get(&f.url))
        .filter(|img| img.error().is_none());
    let folder = if let Some(front) = images.next() {
        let card = |img: &rune::Image, x, y, angle| {
            el().absolute(x, y)
                .size(18.0, 18.0)
                .radius(3.5)
                .fill(k.c.bg_base)
                .center()
                .rotate(angle)
                .child(
                    el().size(16.0, 16.0)
                        .clip_rounded(2.5)
                        .pixels_fit(img.pixels(), SurfaceFit::Fill),
                )
        };
        el().size(32.0, 32.0)
            .child(
                el().absolute(3.0, 9.0)
                    .size(26.0, 18.0)
                    .radius(4.0)
                    .fill(k.c.icon_muted),
            )
            .children(images.next().map(|back| card(back, 11.0, 3.0, 0.19)))
            .child(card(front, 3.0, 5.0, -0.17))
            .child(
                icon(&icons::FOLDER_FRONT, 32.0)
                    .absolute(0.0, 0.0)
                    .color(k.c.icon_base),
            )
            .child(
                icon(&icons::FOLDER_FRONT, 29.0)
                    .absolute(1.5, 2.0)
                    .color(k.c.layer_03),
            )
    } else {
        icon(&icons::FOLDER, 18.0).color(k.c.icon_base)
    };
    row()
        .key("chat-files-trigger")
        .role("button")
        .label("Chat files")
        .focusable(true)
        .cursor(Cursor::Pointer)
        .center()
        .min_w(44.0)
        .h(if phone { 44.0 } else { 34.0 })
        .px(6.0)
        .gap(5.0)
        .radius(8.0)
        .hover_fill(k.c.hover)
        .child(folder)
        .children((!phone).then(|| text("Files").font(k.ty.ui_medium).color(k.c.text_base)))
        .on_press(|s: &mut AppState| {
            s.close_popovers();
            s.chat_files.query = TextEdit::default();
            s.chat_files.folded = [false; 2];
            s.modal = ActiveModal::ChatFiles;
        })
}

pub(super) fn panel(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let phone = super::is_phone(cx);
    let (vw, vh) = cx.window_size();
    let width = if phone {
        vw - 2.0 * MODAL_PADDING
    } else {
        270.0
    };
    let edge = ((width - 12.0) / 3.0).floor();
    let height = (edge * if phone { 0.96 } else { 0.90 }).round();
    let files = &s.chat_files;
    let filter = files.query.text.trim().to_lowercase();
    let mut results = col()
        .key("chat-files-results")
        .w_full()
        .gap(12.0)
        .scroll(ScrollSpec::default());
    let mut empty = true;
    for (idx, (title, items)) in [("Outputs", &files.outputs), ("Sources", &files.sources)]
        .into_iter()
        .enumerate()
    {
        let visible: Vec<_> = items
            .iter()
            .filter(|f| filter.is_empty() || f.name.to_lowercase().contains(&filter))
            .collect();
        if visible.is_empty() {
            continue;
        }
        if !empty {
            results = results.child(el().h(1.0).w_full().fill(k.c.border_base));
        }
        empty = false;
        let open = !files.folded[idx];
        results = results.child(
            disclosure(title, open, k)
                .key(title)
                .on_press(move |s: &mut AppState| s.chat_files.folded[idx] = open),
        );
        if open {
            let images = gallery(s, visible.iter().copied());
            for chunk in visible.chunks(3) {
                let mut line = row().w_full().gap(6.0);
                for file in chunk {
                    line = line.child(tile(s, file, &images, Tile::Grid(edge, height), k));
                }
                results = results.child(line);
            }
        }
    }
    if empty {
        results = results.child(
            text(if filter.is_empty() {
                "No files in loaded messages"
            } else {
                "No matching files"
            })
            .font(k.ty.ui)
            .color(k.c.text_muted)
            .wrap(),
        );
    }
    if s.current
        .as_ref()
        .is_some_and(|c| c.older_cursor().is_some())
    {
        results = results.child(
            Button::new(if s.loading_older {
                "Loading…"
            } else {
                "Load older messages"
            })
            .variant(ButtonVariant::Ghost)
            .disabled(s.loading_older)
            .on_press(AppState::load_older)
            .build(k)
            .key("files-older"),
        );
    }
    let search = TextInput::new(&files.query)
        .width(None)
        .leading_icon(&icons::SEARCH)
        .label("Find a file")
        .placeholder("Find a file")
        .on_edit(|s: &mut AppState| &mut s.chat_files.query)
        .on_change(|s: &mut AppState, tx| {
            s.chat_files.folded = [false; 2];
            tx.scroll_to_y("chat-files-results", 0.0);
        })
        .build(k)
        .key("file-search");
    let results = if phone {
        results.h(
            (vh - cx.keyboard_inset() - cx.safe_area()[0] - cx.safe_area()[2] - 180.0)
                .clamp(76.0, 514.0),
        )
    } else {
        results.max_h((vh - 185.0).max(80.0))
    };
    let content = col().w_full().gap(14.0).child(search).child(results);
    if phone {
        Modal::new("chat-files", "Chat files")
            .child(content)
            .build(k, cx, layer);
    } else {
        Popover::new("chat-files")
            .at(
                vw - 14.0,
                cx.layout("chat-header")
                    .map(|r| r[1] + r[3])
                    .unwrap_or(46.0),
            )
            .title("Chat files")
            .width(296.0)
            .padding(13.0)
            .placement(Placement::BottomEnd)
            .open(true)
            .on_close(AppState::close_modal)
            .child(content)
            .build_overlay(k, layer);
    }
}

fn disclosure(label: &str, open: bool, k: &Kit) -> El {
    row()
        .role("button")
        .label(label)
        .focusable(true)
        .expanded(open)
        .cursor(Cursor::Pointer)
        .center_y()
        .gap(6.0)
        .py(2.0)
        .child(text(label).font(k.ty.text_small).color(k.c.text_muted))
        .child(
            icon(
                if open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                13.0,
            )
            .color(k.c.icon_muted),
        )
}

fn gallery<'a>(
    s: &AppState,
    files: impl Iterator<Item = &'a LightboxItem>,
) -> Arc<Vec<LightboxItem>> {
    Arc::new(
        files
            .filter(|f| is_image_path(&f.name) && !s.failed_images.contains(&f.url))
            .cloned()
            .collect(),
    )
}

pub(super) fn media_strip(
    s: &AppState,
    session: &str,
    row_id: Option<i64>,
    paths: &[String],
    user: bool,
    k: &Kit,
) -> El {
    let files: Vec<_> = paths.iter().map(|p| item(session, p, row_id)).collect();
    let images = gallery(s, files.iter());
    let mut reel = col().gap(6.0).min_w(0.0);
    if files.len() > 1 {
        let key = files[0].url.clone();
        let open = !s.chat_files.collapsed.contains_key(&key);
        let kind = if images.len() == files.len() {
            "images"
        } else {
            "files"
        };
        let group: Vec<_> = files.iter().map(|f| f.url.clone()).collect();
        reel = reel.child(
            disclosure(&format!("{} {kind}", files.len()), open, k)
                .key("toggle-files")
                .on_press(move |s: &mut AppState| {
                    if s.chat_files.collapsed.remove(&key).is_none() {
                        s.chat_files.collapsed.insert(key.clone(), group.clone());
                    }
                }),
        );
        if !open {
            return reel;
        }
    }
    if files.len() == 1 && images.len() == 1 {
        return tile(s, &files[0], &images, Tile::Single, k);
    }
    let (w, h) = if user { (117.0, 78.0) } else { (156.0, 104.0) };
    let mut strip = row()
        .key("file-reel")
        .gap(7.0)
        .scroll_x()
        .scroll_edge_fade(20.0)
        .scroll_x_wheel(true);
    for file in &files {
        strip = strip.child(tile(s, file, &images, Tile::Reel(w, h), k));
    }
    reel.child(strip)
}

enum Tile {
    Single,
    Reel(f32, f32),
    Grid(f32, f32),
}

fn tile(
    s: &AppState,
    file: &LightboxItem,
    images: &Arc<Vec<LightboxItem>>,
    layout: Tile,
    k: &Kit,
) -> El {
    let (w, h) = match layout {
        Tile::Single => (220.0, 150.0),
        Tile::Reel(w, h) | Tile::Grid(w, h) => (w, h),
    };
    let grid = matches!(layout, Tile::Grid(..));
    let image = is_image_path(&file.name);
    let failed = s.failed_images.contains(&file.url)
        || s.fetched_images
            .get(&file.url)
            .is_some_and(|img| img.error().is_some());
    let mut button = col()
        .key(if grid {
            format!("grid-{}", file.url)
        } else {
            inline_key(file)
        })
        .w(w)
        .gap(4.0)
        .role("button")
        .focusable(true)
        .cursor(Cursor::Pointer)
        .label(format!("View {}", file.name))
        .radius(8.0)
        .hover_fill(k.c.hover);
    let visual = if let Some(img) = s
        .fetched_images
        .get(&file.url)
        .filter(|img| img.error().is_none())
    {
        el().size(w, h).pixels_fit(
            img.pixels(),
            if matches!(layout, Tile::Single) {
                SurfaceFit::Fit
            } else {
                SurfaceFit::Fill
            },
        )
    } else if let Some(thumb) = s.chat_files.thumbnails.get(&file.url) {
        thumb.render(k, w, h)
    } else if failed || !previewable_file(&file.name) {
        Thumbnail::Unavailable.render(k, w, h)
    } else {
        if !image && file.url.starts_with("/api/file?") {
            let pending = file.clone();
            button = button.on_visible(move |s: &mut AppState, visible, _| {
                if visible {
                    s.queue_thumbnail(&pending)
                }
            });
        }
        el().size(w, h).fill(k.c.layer_02)
    };
    button = button.child(
        visual
            .radius(8.0)
            .clip_rounded(8.0)
            .border(1.0, k.c.border_base),
    );
    if grid || !image || failed {
        button = button.child(
            text(&file.name)
                .w(w)
                .truncate()
                .font(if grid && w < 100.0 {
                    k.ty.small
                } else {
                    k.ty.text_small
                })
                .align(if grid { Align::Center } else { Align::Start })
                .color(k.c.text_muted),
        );
    }
    let file = file.clone();
    let images = images.clone();
    button.on_press_tx(move |s: &mut AppState, tx| {
        if let Some(index) = images.iter().position(|img| img.url == file.url) {
            s.open_lightbox(images.as_ref().clone(), index, tx);
        } else if file.url.starts_with("/api/file?") {
            s.open_link(&format!("{}{}", s.origin_str(), file.url), tx);
        }
        s.chat_files.return_to_grid = grid
            && matches!(
                s.modal,
                ActiveModal::Attachment(_) | ActiveModal::Lightbox { .. }
            );
    })
}
