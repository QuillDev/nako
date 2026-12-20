use nako_client_ui_common::icons;
use nako_client_state::{AppState, Video, VideoPlayback as Playback};
use nako_rune_ui::lightbox::GalleryKind;
use rune::{
    Color, Cursor, Cx, Drag, El, Icon, Key, Phase, Player, PlayerState, SurfaceFit, Tx, col, el,
    icon, row, text,
};
use rune_kit::{
    Button, ButtonVariant, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement, Slider,
    WindowTitlebar,
};

fn button(glyph: &'static Icon, label: &str) -> IconButton {
    IconButton::new(glyph)
        .variant(IconButtonVariant::Ghost)
        .label(label)
        .side(34.)
}

pub fn fullscreen(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let Some(v) = &s.chat_files.video else { return };
    let [top, right, bottom, left] = cx.safe_area();
    let chrome = cx.chrome_insets();
    let mut menus = Vec::new();
    let viewer = panel(k, v, cx, &mut menus)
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
    layer.extend(menus);
}

fn panel(k: &Kit, v: &Video, cx: &Cx<AppState>, menus: &mut Vec<El>) -> El {
    let chrome = cx.chrome_insets();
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
    // Web's 2D canvas paints video after overlays. Leave the menu clear of that surface.
    #[cfg(target_arch = "wasm32")]
    let frame = if v.speed_open && cx.renderer_kind().is_cpu() {
        let (width, height) = cx.window_size();
        let backdrop = col().w_full().grow(1.).min_h(0.).fill(Color::BLACK);
        if width > height {
            backdrop.pr(240.).child(frame)
        } else {
            let row_height = if k.touch_controls() { 44. } else { 28. };
            backdrop.pb(SPEEDS.len() as f32 * row_height + 12.).child(frame)
        }
    } else {
        frame
    };
    let speed = speed_menu(p, k, v.speed_open, menus);
    panel.items_center().child(frame).child(controls(p, k, speed))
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

const SPEEDS: [f32; 7] = [0.5, 0.75, 1., 1.25, 1.5, 1.75, 2.];

fn speed_menu(p: &Player, k: &Kit, open: bool, menus: &mut Vec<El>) -> El {
    let current = p.rate();
    let trigger = Button::new(format!("{current}×"))
        .variant(ButtonVariant::Ghost)
        .help("Playback speed")
        .expanded(open)
        .build(k)
        .px(4.)
        .w(48.)
        .min_h(34.);
    let mut menu = Menu::new("video-speed")
        .label("Playback speed")
        .trigger(trigger)
        .open(open)
        .placement(Placement::TopEnd)
        .min_width(112.)
        .padding(4.)
        .check_color(k.c.icon_accent)
        .on_toggle(move |s: &mut AppState| s.set_speed_menu(!open))
        .on_close(|s: &mut AppState| s.set_speed_menu(false));
    if !open {
        return menu.build_trigger(k);
    }
    for rate in SPEEDS {
        let player = p.clone();
        menu = menu.item(
            MenuItem::new(format!("{rate}×"))
                .checked(rate == current)
                .on_select(move |s: &mut AppState| {
                    player.set_rate(rate);
                    s.set_speed_menu(false);
                }),
        );
    }
    menu.build(k, menus)
}

fn controls(p: &Player, k: &Kit, speed: El) -> El {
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
        .child(speed)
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
