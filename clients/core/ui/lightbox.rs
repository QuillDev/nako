use crate::icons;
use crate::state::{ActiveModal, AppState};
pub use nako_rune_ui::lightbox::{LIGHTBOX_KEY, LightboxState};
use nako_rune_ui::lightbox::{CORNER_SIZE, Lightbox, LightboxHost, floating_circle};
use rune::{Cx, El, Tx};
use rune_kit::Kit;

impl LightboxHost for AppState {
    fn lightbox_mut(&mut self) -> &mut LightboxState {
        &mut self.lightbox
    }

    fn step_lightbox(&mut self, delta: isize) {
        if matches!(self.modal, ActiveModal::Video) {
            self.step_video(delta);
        } else {
            AppState::step_lightbox(self, delta);
        }
    }
}

#[cfg(target_os = "android")]
pub(super) struct Original {
    preview: rune::ImageId,
    image: rune::Image,
    ready: bool,
}

#[cfg(target_os = "android")]
impl AppState {
    // Keep just the selected original alive. The preview stays on screen until
    // the upload wakes us for a layout pass with the original dimensions.
    pub fn poll_original(&mut self) -> bool {
        let selected = match &self.modal {
            ActiveModal::Lightbox { items, index } => items.get(*index),
            _ => None,
        };
        let Some((preview, bytes)) = selected.and_then(|item| {
            self.fetched_images
                .get(&item.url)
                .zip(self.fetched_image_bytes.get(&item.url))
        }) else {
            return self.chat_files.original.take().is_some();
        };
        let slot = &mut self.chat_files.original;
        slot.take_if(|o| o.preview != preview.id());
        let original = slot.get_or_insert_with(|| Original {
            preview: preview.id(),
            image: self.image_cache.load_keyed(preview.id(), bytes.clone()),
            ready: false,
        });
        let image = &original.image;
        if !image.is_ready() || image.error().is_some() {
            return false;
        }
        let ready = image.is_resident() || image.is_animated() || rune::gpu_ready_instant().is_none();
        if !ready {
            image.warm();
        }
        let changed = original.ready != ready;
        original.ready = ready;
        changed
    }
}

pub fn build_lightbox(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let (image, key, index, count, item) = match &s.modal {
        ActiveModal::Lightbox { items, index } => {
            let Some(item) = items.get(*index) else { return };
            let image = s.fetched_images.get(&item.url);
            #[cfg(target_os = "android")]
            let image = image.map(|preview| match &s.chat_files.original {
                Some(o) if o.ready && o.preview == preview.id() => &o.image,
                _ => preview,
            });
            (image, &item.url, *index, items.len(), Some(item))
        }
        ActiveModal::Attachment(p) => (p.image(), &p.name, p.index, p.count, None),
        _ => return,
    };
    let failed = item.is_some_and(|i| s.failed_images.contains(&i.url));
    let mut actions = Vec::new();

    if s.viewed_file_url().is_some_and(|url| s.chat_files.has(url)) {
        actions.push(
            floating_circle(
                "show-in-chat",
                CORNER_SIZE,
                &icons::MESSAGE_SQUARE,
                16.0,
                "Show in chat",
            )
            .on_press(AppState::show_in_chat),
        );
    }
    if let Some(item) = item.filter(|_| !failed) {
        let dl_url = item.url.clone();
        let dl_name = item.name.clone();
        actions.push(
            floating_circle(
                "lightbox-download",
                CORNER_SIZE,
                &icons::ARROW_DOWN_TO_LINE,
                16.0,
                format!("Download {}", item.name),
            )
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                s.download_lightbox_image(dl_url.clone(), dl_name.clone(), tx);
            }),
        );
    }

    if matches!(&s.modal, ActiveModal::Attachment(p) if p.downloadable()) {
        actions.push(
            floating_circle(
                "lightbox-download",
                CORNER_SIZE,
                &icons::ARROW_DOWN_TO_LINE,
                16.0,
                "Download",
            )
            .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.save_preview(tx)),
        );
    }

    Lightbox {
        image,
        key,
        index,
        count,
        failed,
        paginated: item.is_none(),
        actions,
    }
    .build(&s.lightbox, k, cx, layer);
}
