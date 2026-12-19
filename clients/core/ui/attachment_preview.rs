#[cfg(target_os = "android")]
mod android_html;
#[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
mod html;

use std::io::Cursor;
use std::sync::Arc;

use calamine::{Data, Reader, Xlsx};
use hayro::{PixmapSettings, hayro_syntax::Pdf, vello_cpu::color::palette::css::WHITE};
use rune::{Cx, El, FileHandle, Image, col, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit};

use super::{lightbox, modal::Modal};
use crate::icons;
use crate::model::{is_image_path, is_text_path};
use crate::state::{ATTACHMENT_THUMB_PT, ActiveModal, AppState};

const MAX_BYTES: u64 = 32 * 1024 * 1024;
const ROWS: usize = 100;
const COLS: usize = 20;
const UNAVAILABLE: &str = "Couldn’t preview this file.";
const TOO_LARGE: &str = "Preview is limited to files up to 32 MB.";

#[derive(Clone, Debug)]
pub struct Preview {
    pub name: String,
    loading: bool,
    pub(super) url: Option<String>,
    decoding: Option<Image>,
    request: Arc<()>,
    bytes: Option<Arc<Vec<u8>>>,
    pub index: usize,
    pub count: usize,
    content: Content,
}

#[derive(Clone, Debug)]
enum Content {
    Loading,
    Image(Image),
    #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
    Html(html::View),
    Table(Table),
    Text(String),
    Error(&'static str),
}

#[derive(Clone, Debug, Default)]
struct Table {
    sheet: Option<String>,
    rows: Vec<Vec<String>>,
    clipped: bool,
}

enum Page {
    Image(Vec<u8>),
    Pdf(hayro::vello_cpu::Pixmap, usize),
    Table(Table, usize),
    Text(String),
}

impl AppState {
    pub(crate) fn load_attachment_thumbnail(key: String, file: FileHandle) {
        if file.size().is_some_and(|n| n > MAX_BYTES) {
            return;
        }
        let finish = move |bytes: std::io::Result<Vec<u8>>| {
            if let Ok(bytes) = bytes
                && bytes.len() as u64 <= MAX_BYTES
                && let Some(app) = crate::WAKE_SLOT.get()
            {
                app.update(move |s, _| {
                    let preview = s.image_cache.load_scaled(bytes, ATTACHMENT_THUMB_PT, 2.0);
                    if let Some(item) = s.pending_attachments().find(|a| a.key == key) {
                        item.preview = Some(preview);
                    }
                });
            }
        };
        let limit = MAX_BYTES as usize + 1;
        #[cfg(not(target_arch = "wasm32"))]
        let _ = rune::task::spawn("attachment-thumbnail", move || {
            finish(file.read_range_bytes(0, limit));
        });
        #[cfg(target_arch = "wasm32")]
        wasm_bindgen_futures::spawn_local(async move {
            finish(file.read_range(0, limit).await);
        });
    }

    pub fn preview_attachment(&mut self, idx: usize) {
        let Some(item) = self.attachments.get(idx) else {
            return;
        };
        let file = item.handle.clone().unwrap_or_else(|| match &item.bytes {
            Some(bytes) => FileHandle::from_bytes(&item.name, bytes.clone()),
            None => FileHandle::from_path(&item.path),
        });
        let mut preview = Preview::new(item.name.clone(), None);
        preview.load(Some(file), 0);
        self.lightbox.reset();
        self.modal = ActiveModal::Attachment(Box::new(preview));
    }

    pub fn preview_chat_file(&mut self, url: String, name: String) {
        let preview = Preview::new(name, Some(url.clone()));
        #[cfg(target_arch = "wasm32")]
        if crate::model::is_html_path(&preview.name) && crate::api::is_file(&url) {
            let mut preview = preview;
            preview.loading = false;
            preview.content = Content::Html(html::View::new(url.into()));
            self.modal = ActiveModal::Attachment(Box::new(preview));
            return;
        }
        self.send_cmd(crate::backend::BackendCmd::FetchPreview {
            url,
            thumbnail: false,
            request: preview.request.clone(),
        });
        self.lightbox.reset();
        self.modal = ActiveModal::Attachment(Box::new(preview));
    }

    pub fn receive_preview(&mut self, request: Arc<()>, bytes: Option<Vec<u8>>) {
        let ActiveModal::Attachment(p) = &mut self.modal else {
            return;
        };
        if !Arc::ptr_eq(&p.request, &request) {
            return;
        }
        if let Some(bytes) = bytes {
            #[cfg(target_os = "android")]
            if crate::model::is_html_path(&p.name) {
                if android_html::show(&bytes, &p.name) {
                    self.close_modal();
                } else {
                    p.loading = false;
                    p.content = Content::Error(UNAVAILABLE);
                }
                return;
            }
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            if crate::model::is_html_path(&p.name) {
                p.loading = false;
                p.content = Content::Html(html::View::new(String::from_utf8_lossy(&bytes).into()));
                return;
            }
            p.bytes = Some(Arc::new(bytes));
            p.load(None, 0);
        } else {
            p.loading = false;
            p.content =
                Content::Error("This file is no longer available or is too large to preview.");
        }
    }

    pub fn save_preview(&mut self, tx: &mut rune::Tx) {
        if let ActiveModal::Attachment(p) = &self.modal {
            if let Some(bytes) = &p.bytes {
                Self::save_file(bytes.clone(), p.name.clone(), tx);
            } else if let Some(url) = &p.url {
                self.download_chat_file(url.clone(), p.name.clone(), tx);
            }
        }
    }

    // Decoding wakes the app, but a layout pass is needed to fit the actual dimensions.
    pub fn finish_preview_decode(&mut self, tx: &mut rune::Tx) -> bool {
        let ActiveModal::Attachment(p) = &mut self.modal else {
            return false;
        };
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Content::Html(view) = &p.content && !view.mount(false) {
            p.content = Content::Error(UNAVAILABLE);
            return true;
        }
        let Some(img) = p.decoding.take_if(|img| img.is_ready()) else {
            return false;
        };
        p.loading = false;
        p.content = Content::Image(img);
        self.lightbox.reset();
        tx.focus_when_shown(lightbox::LIGHTBOX_KEY, false);
        true
    }

    pub fn step_preview(&mut self, delta: isize) {
        let ActiveModal::Attachment(p) = &mut self.modal else {
            return;
        };
        let next = p.index.saturating_add_signed(delta);
        if next != p.index && next < p.count && !p.loading {
            p.load(None, next);
        }
    }
}

impl Preview {
    fn new(name: String, url: Option<String>) -> Self {
        Self {
            name,
            url,
            loading: true,
            decoding: None,
            request: Arc::new(()),
            bytes: None,
            index: 0,
            count: 1,
            content: Content::Loading,
        }
    }

    pub fn downloadable(&self) -> bool {
        self.url.is_some() && !matches!(self.content, Content::Loading)
    }

    fn load(&mut self, file: Option<FileHandle>, index: usize) {
        self.loading = true;
        let request = self.request.clone();
        let name = self.name.to_ascii_lowercase();
        let cached = self.bytes.clone();
        let finish = move |data: Result<Arc<Vec<u8>>, &'static str>| {
            let mut cache = None;
            let page = data.and_then(|bytes| {
                if bytes.len() as u64 > MAX_BYTES {
                    return Err(TOO_LARGE);
                }
                if is_image_path(&name) {
                    return Ok(Page::Image(Arc::unwrap_or_clone(bytes)));
                }
                let page = std::panic::catch_unwind(|| parse(&name, &bytes, index, 2048.0))
                    .unwrap_or(Err(UNAVAILABLE))?;
                if matches!(page, Page::Pdf(_, 2..) | Page::Table(_, 2..)) {
                    cache = Some(bytes);
                }
                Ok(page)
            });
            if let Some(app) = crate::WAKE_SLOT.get() {
                app.update(move |s, tx| {
                    let ActiveModal::Attachment(p) = &mut s.modal else {
                        return;
                    };
                    // Closing and reopening even the same file invalidates the old result.
                    if !Arc::ptr_eq(&p.request, &request) {
                        return;
                    }
                    p.index = index;
                    if p.url.is_none() {
                        p.bytes = cache;
                    }
                    match page {
                        Ok(Page::Image(bytes)) => {
                            p.decoding = Some(if name.ends_with(".svg") {
                                s.image_cache.svg(bytes, 2048.0, 1.0)
                            } else {
                                s.image_cache.load(bytes)
                            });
                        }
                        Ok(Page::Pdf(page, count)) => {
                            p.count = count;
                            p.decoding = Some(s.image_cache.rgba(
                                page.width().into(),
                                page.height().into(),
                                page.data_as_u8_slice().to_vec(),
                            ));
                        }
                        Ok(Page::Table(table, count)) => {
                            p.count = count;
                            p.content = Content::Table(table);
                        }
                        Ok(Page::Text(body)) => p.content = Content::Text(body),
                        Err(err) => p.content = Content::Error(err),
                    }
                    p.loading = p.decoding.is_some();
                    s.finish_preview_decode(tx);
                });
            }
        };
        #[cfg(not(target_arch = "wasm32"))]
        if rune::task::spawn("attachment-preview", move || {
            use std::io::Read;
            finish(if let Some(file) = file {
                let mut data = Vec::new();
                match file
                    .reader()
                    .and_then(|r| r.take(MAX_BYTES + 1).read_to_end(&mut data))
                {
                    Ok(_) => Ok(Arc::new(data)),
                    Err(_) => Err(UNAVAILABLE),
                }
            } else {
                cached.ok_or(UNAVAILABLE)
            });
        })
        .is_err()
        {
            self.loading = false;
            self.content = Content::Error(UNAVAILABLE);
        }
        #[cfg(target_arch = "wasm32")]
        wasm_bindgen_futures::spawn_local(async move {
            finish(match file {
                Some(f) if f.size().is_some_and(|n| n > MAX_BYTES) => Err(TOO_LARGE),
                Some(f) => f.read().await.map(Arc::new).map_err(|_| UNAVAILABLE),
                None => cached.ok_or(UNAVAILABLE),
            });
        });
    }

    pub fn image(&self) -> Option<&Image> {
        if let Content::Image(img) = &self.content {
            Some(img)
        } else {
            None
        }
    }

    pub fn build(&self, s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
        let mut dialog = Modal::new("attachment-preview", &self.name);
        let mut footer = row().w_full().center_y().gap(8.0);
        let mut has_footer = false;
        let body = match &self.content {
            #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
            Content::Html(view) => {
                layer.push(view.fullscreen(&self.name, k, cx));
                return;
            }
            Content::Image(_) => {
                return lightbox::build_lightbox(s, k, cx, layer);
            }
            Content::Loading => text("Loading preview…").font(k.ty.ui).color(k.c.text_muted),
            Content::Error(err) => text(*err).font(k.ty.ui).color(k.c.text_muted).wrap(),
            Content::Text(body) => {
                dialog = dialog.width(780.0);
                text(body)
                    .font(k.ty.mono)
                    .color(k.c.text_base)
                    .wrap()
                    .w_full()
            }
            Content::Table(table) => {
                let (grid, width) = table.grid(k);
                dialog = dialog.width((width + 40.0).clamp(400.0, 980.0));
                if let Some(sheet) = &table.sheet {
                    has_footer = true;
                    footer = footer.child(
                        text(sheet)
                            .font(k.ty.ui_medium)
                            .color(k.c.text_base)
                            .truncate()
                            .grow(1.0),
                    );
                    if self.count > 1 {
                        footer = footer
                            .child(
                                IconButton::new(&icons::CHEVRON_LEFT)
                                    .variant(IconButtonVariant::Ghost)
                                    .label("Previous sheet")
                                    .disabled(self.index == 0)
                                    .on_press(|s: &mut AppState| s.step_preview(-1))
                                    .build(k)
                                    .key("prev-sheet"),
                            )
                            .child(
                                text(format!("{} / {}", self.index + 1, self.count))
                                    .font(k.ty.small)
                                    .color(k.c.text_muted),
                            )
                            .child(
                                IconButton::new(&icons::CHEVRON_RIGHT)
                                    .variant(IconButtonVariant::Ghost)
                                    .label("Next sheet")
                                    .disabled(self.index + 1 == self.count)
                                    .on_press(|s: &mut AppState| s.step_preview(1))
                                    .build(k)
                                    .key("next-sheet"),
                            );
                    }
                }
                grid
            }
        };
        if let Some(url) = &self.url
            && s.chat_files.has(url)
        {
            has_footer = true;
            footer = footer.justify_end().child(
                IconButton::new(&icons::MESSAGE_SQUARE)
                    .variant(IconButtonVariant::Ghost)
                    .label("Show in chat")
                    .on_press(AppState::show_in_chat)
                    .build(k)
                    .key("show-in-chat"),
            );
        }
        if self.downloadable() {
            has_footer = true;
            footer = footer.justify_end().child(
                IconButton::new(&icons::ARROW_DOWN_TO_LINE)
                    .variant(IconButtonVariant::Ghost)
                    .label("Download")
                    .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.save_preview(tx))
                    .build(k)
                    .key("download-preview"),
            );
        }
        if has_footer {
            dialog = dialog.footer(footer);
        }
        dialog.child(body).build(k, cx, layer);
    }
}

fn parse(name: &str, bytes: &Arc<Vec<u8>>, index: usize, edge: f32) -> Result<Page, &'static str> {
    if name.ends_with(".pdf") {
        let pdf = Pdf::new(bytes.clone()).map_err(|_| UNAVAILABLE)?;
        let page = pdf.pages().get(index).ok_or(UNAVAILABLE)?;
        let (w, h) = page.render_dimensions();
        let scale = edge / w.max(h);
        if !scale.is_finite() || !(w * scale >= 1.0 && h * scale >= 1.0) {
            return Err(UNAVAILABLE);
        }
        let settings = PixmapSettings {
            x_scale: scale,
            y_scale: scale,
            bg_color: WHITE,
        };
        let bitmap = hayro::render(
            page,
            &Default::default(),
            &Default::default(),
            &Default::default(),
            &settings,
        );
        return Ok(Page::Pdf(bitmap, pdf.pages().len()));
    }
    let mut table = Table::default();
    if name.ends_with(".xlsx") {
        // A small workbook on disk can still expand into a huge shared string table.
        let archive =
            zip::ZipArchive::new(Cursor::new(bytes.as_slice())).map_err(|_| UNAVAILABLE)?;
        let mut total = 0u64;
        for i in 0..archive.len() {
            let entry = archive.by_index_data(i).map_err(|_| UNAVAILABLE)?;
            total = total.saturating_add(entry.size());
            if total > 64 * 1024 * 1024 {
                return Err("Workbook is too large to preview.");
            }
        }
        let mut book = Xlsx::new(Cursor::new(bytes.as_slice())).map_err(|_| UNAVAILABLE)?;
        let sheets = book.sheet_names();
        let sheet = sheets.get(index).ok_or(UNAVAILABLE)?;
        table.sheet = Some(sheet.clone());
        // Stream cells instead of allocating a rectangle up to the last formatted cell.
        let mut cells = book
            .worksheet_cells_reader(sheet)
            .map_err(|_| UNAVAILABLE)?;
        while let Some(cell) = cells.next_cell().map_err(|_| UNAVAILABLE)? {
            let (r, c) = cell.get_position();
            if r as usize >= ROWS {
                table.clipped = true;
                break;
            }
            if (c as usize) < COLS {
                table.set(
                    r as usize,
                    c as usize,
                    &Data::from(cell.get_value().clone()).to_string(),
                );
            } else {
                table.clipped = true;
            }
        }
        return Ok(Page::Table(table, sheets.len()));
    }
    if name.ends_with(".csv") || name.ends_with(".tsv") {
        let mut reader = csv::ReaderBuilder::new()
            .has_headers(false)
            .flexible(true)
            .delimiter(if name.ends_with(".tsv") { b'\t' } else { b',' })
            .from_reader(bytes.as_slice());
        for (r, record) in reader.records().enumerate() {
            if r == ROWS {
                table.clipped = true;
                break;
            }
            let record = record.map_err(|_| UNAVAILABLE)?;
            table.clipped |= record.len() > COLS;
            for (c, value) in record.iter().take(COLS).enumerate() {
                table.set(r, c, value);
            }
        }
        return Ok(Page::Table(table, 1));
    }
    if is_text_path(name) {
        let end = bytes.len().min(32768);
        let mut body = String::from_utf8_lossy(&bytes[..end]).into_owned();
        if end < bytes.len() {
            body.push_str("\n…");
        }
        return Ok(Page::Text(body));
    }
    Err("No preview for this file type.")
}

impl Table {
    fn set(&mut self, r: usize, c: usize, value: &str) {
        if r >= self.rows.len() {
            self.rows.resize_with(r + 1, Vec::new);
        }
        let row = &mut self.rows[r];
        if c >= row.len() {
            row.resize(c + 1, String::new());
        }
        row[c] = value.chars().take(256).collect();
    }

    fn grid(&self, k: &Kit) -> (El, f32) {
        if self.rows.is_empty() {
            return (
                text("No data to preview")
                    .font(k.ty.ui)
                    .color(k.c.text_muted),
                0.0,
            );
        }
        let cols = self.rows.iter().map(Vec::len).max().unwrap_or(0);
        let widths: Vec<f32> = (0..cols)
            .map(|c| {
                let chars = self
                    .rows
                    .iter()
                    .filter_map(|r| r.get(c))
                    .map(|v| v.chars().count())
                    .max()
                    .unwrap_or(0);
                (chars as f32 * 8.0 + 28.0).clamp(88.0, 280.0)
            })
            .collect();
        let width = widths.iter().sum();
        let mut grid = col().w(width);
        for (r, cells) in self.rows.iter().enumerate() {
            let mut line = row().w(width).h(34.0).center_y();
            if r == 0 {
                line = line.fill(k.c.layer_02);
            } else if r % 2 == 0 {
                line = line.fill(k.c.layer_02.alpha(0.4));
            }
            for (c, w) in widths.iter().enumerate() {
                let value = cells.get(c).map(String::as_str).unwrap_or("");
                line = line.child(
                    text(value)
                        .w(*w)
                        .px(12.0)
                        .font(if r == 0 { k.ty.ui_medium } else { k.ty.ui })
                        .color(k.c.text_base)
                        .truncate(),
                );
            }
            grid = grid.child(line);
        }
        let scroll = row()
            .key("preview-grid")
            .w_full()
            .scroll_x()
            .scroll_edge_fade(12.0)
            .radius(8.0)
            .clip_rounded(8.0)
            .border(1.0, k.c.border_base)
            .child(grid);
        let mut body = col().w_full().gap(8.0).child(scroll);
        if self.clipped {
            body = body.child(
                text(format!(
                    "Preview limited to {ROWS} rows and {COLS} columns."
                ))
                .font(k.ty.small)
                .color(k.c.text_muted),
            );
        }
        (body, width)
    }
}

pub(super) enum Thumbnail {
    #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
    Html([html::View; 2]),
    Video(Option<Image>),
    Page(Image, f32),
    Lines(Vec<Vec<String>>),
    Unavailable,
}

impl Thumbnail {
    #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
    pub(super) fn html(source: std::rc::Rc<str>) -> Self {
        // A docked files grid and an inline tile can be visible at the same time.
        Self::Html(std::array::from_fn(|_| html::View::new(source.clone())))
    }

    pub(super) fn render(&self, k: &Kit, w: f32, h: f32, _grid: bool) -> El {
        let base = col().size(w, h).clip_rounded(8.0).fill(k.c.layer_01);
        match self {
            #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
            Self::Html(views) => views[usize::from(_grid)].thumbnail(w, h),
            Self::Video(Some(frame)) => base.pixels_fit(frame.pixels(), rune::SurfaceFit::Fit),
            Self::Video(None) => base,
            Self::Page(page, ratio) => base.child(
                rune::el()
                    .size(w, w * ratio)
                    .pixels_fit(page.pixels(), rune::SurfaceFit::Fit),
            ),
            Self::Lines(rows) => {
                let cols = rows.iter().map(Vec::len).max().unwrap_or(1).clamp(1, 3);
                let line = h / 8.0;
                let mut grid = base;
                for (i, cells) in rows.iter().take(8).enumerate() {
                    let mut strip = row().size(w, line).center_y();
                    if i % 2 == 0 {
                        strip = strip.fill(k.c.layer_02);
                    }
                    for cell in cells.iter().take(cols) {
                        strip = strip.child(
                            text(cell)
                                .font(rune::TextStyle::new(line * 0.53, 400.0))
                                .color(k.c.text_base)
                                .w(w / cols as f32)
                                .px(2.0)
                                .truncate(),
                        );
                    }
                    grid = grid.child(strip);
                }
                grid
            }
            Self::Unavailable => base
                .center()
                .child(rune::icon(&icons::FILE_TEXT, 22.0).color(k.c.icon_muted)),
        }
    }
}

impl AppState {
    pub(crate) fn receive_thumbnail(&mut self, request: Arc<()>, bytes: Option<Vec<u8>>) {
        let Some((url, name)) = self.chat_files.thumbnail_target() else {
            return;
        };
        if crate::model::is_video_path(&name) {
            let frame = bytes.map(|jpeg| self.image_cache.load(jpeg));
            self.finish_thumbnail(request, url, Thumbnail::Video(frame));
            return;
        }
        let Some(bytes) = bytes else {
            self.finish_thumbnail(request, url, Thumbnail::Unavailable);
            return;
        };
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if crate::model::is_html_path(&name) {
            let thumb = Thumbnail::html(String::from_utf8_lossy(&bytes).into());
            self.finish_thumbnail(request, url, thumb);
            return;
        }
        let done = request.clone();
        let target = url.clone();
        let decode = move || {
            let page = std::panic::catch_unwind(|| {
                #[cfg(target_os = "android")]
                if crate::model::is_html_path(&name) {
                    return android_html::thumbnail(&bytes).map(Page::Image).ok_or(UNAVAILABLE);
                }
                parse(&name, &Arc::new(bytes), 0, 320.0)
            });
            if let Some(app) = crate::WAKE_SLOT.get() {
                app.update(move |s, _| {
                    let thumb = match page {
                        #[cfg(target_os = "android")]
                        Ok(Ok(Page::Image(png))) => Thumbnail::Page(s.image_cache.load(png), 2.0 / 3.0),
                        Ok(Ok(Page::Pdf(page, _))) => Thumbnail::Page(
                            s.image_cache.rgba(
                                page.width().into(),
                                page.height().into(),
                                page.data_as_u8_slice().to_vec(),
                            ),
                            page.height() as f32 / page.width() as f32,
                        ),
                        Ok(Ok(Page::Table(t, _))) => Thumbnail::Lines(
                            t.rows
                                .into_iter()
                                .take(8)
                                .map(|mut r| {
                                    r.truncate(3);
                                    r
                                })
                                .collect(),
                        ),
                        Ok(Ok(Page::Text(t))) => Thumbnail::Lines(
                            t.lines()
                                .take(8)
                                .map(|l| vec![l.chars().take(80).collect()])
                                .collect(),
                        ),
                        _ => Thumbnail::Unavailable,
                    };
                    s.finish_thumbnail(done, target, thumb);
                });
            }
        };
        #[cfg(not(target_arch = "wasm32"))]
        if rune::task::spawn("file-thumbnail", decode).is_err() {
            self.finish_thumbnail(request, url, Thumbnail::Unavailable);
        }
        #[cfg(target_arch = "wasm32")]
        wasm_bindgen_futures::spawn_local(async move {
            decode();
        });
    }
}
