use crate::icons;
use crate::state::{ActiveModal, AppState, LightboxItem, Screen};
use nako_rune_ui::lightbox::GalleryKind;
use rune::{
    Color, Cursor, Cx, Drag, El, Icon, Key, Phase, Player, PlayerState, SurfaceFit, Tx, col, el, icon, row, text,
};
use rune_kit::{IconButton, IconButtonVariant, Kit, Slider, WindowTitlebar};
use std::sync::Arc;
use std::time::Duration;

pub(crate) struct Video {
    pub file: LightboxItem,
    reel: Arc<[LightboxItem]>,
    index: usize,
    playback: Playback,
    last: Option<(PlayerState, f64, Option<f64>)>,
}

enum Playback {
    #[cfg(not(target_arch = "wasm32"))]
    Fetching(Arc<()>),
    #[cfg(not(target_arch = "wasm32"))]
    Unavailable,
    Loaded(Player),
}

impl Playback {
    fn start(player: Player) -> Self {
        player.set_muted(false);
        player.play();
        Self::Loaded(player)
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Video {
    pub fn waiting_for(&self, request: &Arc<()>) -> bool {
        matches!(&self.playback, Playback::Fetching(r) if Arc::ptr_eq(r, request))
    }
}

impl AppState {
    pub fn play_video(&mut self, file: LightboxItem, reel: Arc<[LightboxItem]>) {
        if !crate::api::is_file(&file.url) || !matches!(self.screen, Screen::Main) {
            return;
        }
        // The browser sends its same-origin cookie. Native decoders get only the
        // bytes from the signed-in client, never a session cookie or local path.
        #[cfg(target_arch = "wasm32")]
        let playback = Playback::start(Player::url(format!("{}{}", self.origin_str(), file.url)));
        #[cfg(not(target_arch = "wasm32"))]
        let playback = {
            let request = Arc::new(());
            self.send_cmd(crate::backend::BackendCmd::FetchPreview {
                url: file.url.clone(),
                thumbnail: false,
                request: request.clone(),
            });
            Playback::Fetching(request)
        };
        self.lightbox.reset();
        self.chat_files.video = Some(Video {
            index: reel.iter().position(|f| f == &file).unwrap_or(0),
            file,
            reel,
            playback,
            last: None,
        });
        self.modal = ActiveModal::Video;
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn receive_video(&mut self, bytes: Option<Vec<u8>>) {
        if let Some(v) = &mut self.chat_files.video {
            v.playback = match (bytes, crate::model::video_format(&v.file.name)) {
                (Some(data), Some((mime, ext))) => Playback::start(Player::stream(
                    rune::MediaStream::from_bytes(data.into(), mime, ext),
                )),
                _ => Playback::Unavailable,
            };
        }
    }

    pub(super) fn step_video(&mut self, delta: isize) {
        let Some(v) = &self.chat_files.video else { return };
        let Some(next) = v.index.checked_add_signed(delta).and_then(|i| v.reel.get(i)) else { return };
        self.play_video(next.clone(), v.reel.clone());
    }

    pub fn hide_video(&mut self) {
        if matches!(self.modal, ActiveModal::Video) {
            self.close_modal();
        } else {
            self.chat_files.video = None;
        }
    }

    pub fn poll_video(&mut self, tx: &mut Tx) -> bool {
        let Some(v) = &mut self.chat_files.video else {
            return false;
        };
        if !matches!(self.screen, Screen::Main) || !matches!(self.modal, ActiveModal::Video) {
            self.hide_video();
            return true;
        }
        let player = match &v.playback {
            Playback::Loaded(player) => player,
            #[cfg(not(target_arch = "wasm32"))]
            _ => return false,
        };
        let state = player.state();
        if matches!(state, PlayerState::Loading | PlayerState::Playing) || player.is_seeking() {
            tx.wake_after(Duration::from_millis(33));
        }
        let current = (state, player.time(), player.duration());
        if v.last.as_ref() == Some(&current) {
            return false;
        }
        v.last = Some(current);
        true
    }
}

fn button(glyph: &'static Icon, label: &str) -> IconButton {
    IconButton::new(glyph)
        .variant(IconButtonVariant::Ghost)
        .label(label)
        .side(34.)
}

pub(super) fn fullscreen(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let Some(v) = &s.chat_files.video else { return };
    let [top, right, bottom, left] = cx.safe_area();
    let chrome = cx.chrome_insets();
    let viewer = panel(k, v, chrome)
        .key("video-viewer")
        .absolute(0., 0.)
        .h_full()
        .pt(top.max(chrome.top))
        .pr(right)
        .pb(bottom)
        .pl(left)
        .focusable(true)
        .autofocus()
        .no_focus_ring()
        .modal_tx(false, |s: &mut AppState, _| s.close_modal())
        .on_key(|s: &mut AppState, ev, _| {
            match ev.key {
                Key::Left => s.step_video(-1),
                Key::Right => s.step_video(1),
                _ => return false,
            }
            true
        });
    layer.push(s.lightbox.gallery_arrows(viewer, cx, GalleryKind::Video, v.index, v.reel.len()));
}

fn panel(k: &Kit, v: &Video, chrome: rune::ChromeInsets) -> El {
    let download = v.file.clone();
    let header = WindowTitlebar::from_insets(chrome)
        .key("video-header")
        .height(chrome.height.max(40.))
        .trailing_padding(5.)
        .gap(0.)
        .fill(k.c.bg_base)
        .leading(icon(&icons::FILM, 17.).color(k.c.icon_base))
        .tabs(
            text(&v.file.name)
                .pl(10.)
                .grow(1.)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .truncate()
                .min_w(0.),
        )
        .trailing(
            button(&icons::ARROW_DOWN_TO_LINE, "Download")
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    s.download_chat_file(download.url.clone(), download.name.clone(), tx);
                })
                .build(k),
        )
        .trailing(
            button(&icons::CLOSE, "Close video")
                .on_press(|s: &mut AppState, _: &mut Tx| s.hide_video())
                .build(k),
        )
        .build(k);
    let panel = col().w_full().fill(k.c.bg_base).child(header);
    let message = |label: &str| {
        el().w_full().center().py(24.).px(12.).child(
            text(label)
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap(),
        )
    };
    let p = match &v.playback {
        #[cfg(not(target_arch = "wasm32"))]
        Playback::Fetching(_) => return panel.child(message("Loading…")),
        Playback::Loaded(p) if !matches!(p.state(), PlayerState::Failed(_)) => p,
        _ => return panel.child(message("Can’t preview this video. Try downloading it.")),
    };
    let player = p.clone();
    let frame = el()
        .w_full()
        .grow(1.)
        .min_h(0.)
        .fill(Color::BLACK)
        .video(p, SurfaceFit::Fit)
        .cursor(Cursor::Pointer)
        .on_drag(move |s: &mut AppState, d: &mut Drag, _: &mut Tx| {
            if !matches!(d.phase, Phase::Up) || d.cancelled() {
                return;
            }
            if d.dy >= 70. && d.dy > d.dx.abs() {
                s.hide_video();
            } else if d.dx.abs() >= 70. && d.dx.abs() > d.dy.abs() {
                s.step_video(if d.dx < 0. { 1 } else { -1 });
            } else if d.dx.hypot(d.dy) < 8. {
                toggle(&player);
            }
        });
    panel.items_center().child(frame).child(controls(p, k))
}

fn toggle(p: &Player) {
    if p.is_playing() {
        p.pause();
    } else {
        p.play();
    }
}

fn clock(t: f64) -> String {
    let seconds = t as u64;
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

fn controls(p: &Player, k: &Kit) -> El {
    let play = p.clone();
    let seek = p.clone();
    let mute = p.clone();
    let volume = p.clone();
    let duration = p.duration().unwrap_or_default();
    let pos = p.time();
    let silent = p.muted() || p.volume() == 0.;
    let play_button = if p.is_playing() {
        button(&icons::PAUSE, "Pause")
    } else {
        button(&icons::PLAY, "Play")
    };
    let sound_button = if silent {
        button(&icons::MUTED, "Unmute")
    } else {
        button(&icons::SOUND, "Mute")
    };
    row()
        .w_full()
        .items_center()
        .gap(4.)
        .px(6.)
        .py(4.)
        .child(
            play_button
                .on_press(move |_: &mut AppState, _: &mut Tx| toggle(&play))
                .build(k),
        )
        .child(
            text(if duration > 0. {
                format!("{} / {}", clock(pos), clock(duration))
            } else {
                "Loading…".to_owned()
            })
            .font(k.ty.small)
            .color(k.c.text_muted),
        )
        .child(
            Slider::new(
                "video-seek",
                if duration > 0. {
                    (pos / duration) as f32
                } else {
                    0.
                },
            )
            .label("Seek")
            .hide_label()
            .fill()
            .on_change(move |_: &mut AppState, value, done| {
                let time = value as f64 * duration;
                if done {
                    seek.seek(time)
                } else {
                    seek.seek_fast(time)
                }
            })
            .build(k),
        )
        .child(
            sound_button
                .on_press(move |_: &mut AppState, _: &mut Tx| {
                    if mute.volume() == 0. {
                        mute.set_volume(1.);
                    }
                    mute.set_muted(!silent);
                })
                .build(k),
        )
        .child(
            Slider::new("video-volume", if silent { 0. } else { p.volume() })
                .label("Volume")
                .hide_label()
                .width(60.)
                .on_change(move |_: &mut AppState, value, _| {
                    volume.set_muted(false);
                    volume.set_volume(value)
                })
                .build(k),
        )
}
