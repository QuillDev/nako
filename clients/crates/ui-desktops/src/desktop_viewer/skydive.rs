use std::cell::RefCell;

use nako_client_contracts::{SkydiveActivity, SkydiveAnnotation, SkydiveAnnotations, SkydiveState};
use nako_client_ui_common::icons;
use nako_client_state::{
    AppState, Prompt, SkydiveControls, skydive_open, skydive_send, skydive_stop, skydive_voice,
};
use nako_client_ui_common::layout as sidebar;
use nako_rune_ui::TextInput;
use rune::{BackdropBlur, Color, El, Pixels, ScrollSpec, Shape, Tx, canvas, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit};

pub fn button(c: &SkydiveControls, k: &Kit, entry: Prompt) -> El {
        let live = c.call.is_some() || c.waiting
            || (c.open() && c.status.as_ref().is_some_and(|s| s.active));
        let mut button = Button::new(if c.call.is_some() {
            "Hang up"
        } else if live {
            if c.private_chat() { "Stop Nako" } else { "Stop Dive" }
        } else if c.open() {
            "Cancel"
        } else if entry == Prompt::PrivateChat {
            "Ask Nako"
        } else {
            "Dive"
        })
        .variant(ButtonVariant::Outline);
        button = if c.open() {
            button.on_press(skydive_stop)
        } else {
            button.on_press(move |s: &mut AppState, tx: &mut Tx| skydive_open(s, entry, tx))
        };
        if live {
            button = button.leading(icon(&icons::STOP_SQUARE, 12.).color(k.c.danger.fg));
        }
        button.build(k)
    }

pub fn composer(c: &SkydiveControls, k: &Kit, width: f32, private: bool) -> El {
        let status = c.status.as_ref().unwrap();
        let connecting = c.call.as_ref().is_some_and(|call| !call.ready);
        let mut options = row().gap(4.).center_y().w_full();
        if !c.private_chat() && (c.call.is_some() || !status.active) {
            let label = match &c.call {
                None => "Call",
                Some(call) if call.muted => "Unmute",
                Some(_) => "Mute",
            };
            options = options.child(
                Button::new(label)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .leading(icon(&icons::MIC, 14.).color(
                        if c.call.as_ref().is_some_and(|c| !c.muted) {
                            k.c.success.icon
                        } else {
                            k.c.icon_muted
                        },
                    ))
                    .disabled(
                        c.call.as_ref().is_some_and(|c| !c.started)
                            || (c.call.is_none() && c.waiting),
                    )
                    .on_press(skydive_voice)
                    .build(k),
            );
        }
        let takeover = c.takeover();
        let guided;
        let message = if let Some(error) = &c.error {
            error
        } else if takeover {
            if c.call.as_ref().is_some_and(|c| c.muted) {
                if status.message.is_empty() {
                    "Nako took over · Mic muted"
                } else {
                    guided = format!("Mic muted · {}", status.message);
                    &guided
                }
            } else if c.call.is_some() {
                if status.message.is_empty() {
                    "Mic live · Nako · Dive paused"
                } else {
                    guided = format!("Mic live · Nako · {}", status.message);
                    &guided
                }
            } else if status.message.is_empty() {
                "Nako took over · Dive paused"
            } else {
                &status.message
            }
        } else if private {
            if !status.message.is_empty() && !status.message.starts_with("Couldn’t") {
                &status.message
            } else if status.message.starts_with("Couldn’t") {
                "Sharing paused · Type or tap to choose an account"
            } else {
                "Sharing paused · Only Nako handles the login"
            }
        } else if c.private_chat() && status.message.is_empty() {
            "Start a private chat with access to this computer."
        } else if connecting {
            "Connecting…"
        } else if c.call.as_ref().is_some_and(|c| c.muted) {
            if status.message.starts_with("Unmute") { &status.message } else { "Mic muted" }
        } else if c.call.is_some() {
            guided = format!("Mic live · OpenAI · {}", status.message);
            &guided
        } else if status.message.is_empty() {
            "Dive shares your screen with OpenAI for control. Call adds your mic. Chats can save screenshots."
        } else {
            &status.message
        };
        let narrow = width < 550.;
        let notice = text(message)
            .font(k.ty.small)
            .color(k.c.text_muted)
            .wrap()
            .max_lines(2);
        let options = if narrow {
            col().w_full().gap(4.).child(options).child(notice)
        } else {
            options.child(notice.grow(1.).min_w(0.).pl(6.))
        };
        let submit = IconButton::new(&icons::ARROW_UP)
            .variant(IconButtonVariant::Submit)
            .side(32.)
            .label("Send instruction")
            .disabled(connecting || c.waiting || c.input.text.trim().is_empty())
            .on_press(skydive_send)
            .build(k);
        let width = (width - 24.).clamp(1., 680.);
        let field = TextInput::new("skydive-prompt", &c.input)
            .width(Some(width))
            .height(44.)
            .label(if c.private_chat() || takeover { "Nako instruction" } else { "Dive instruction" })
            .placeholder(if takeover {
                "Message Nako (or type cancel)"
            } else if private {
                "Answer Nako"
            } else if c.private_chat() {
                "Ask Nako to do something"
            } else {
                "Tell Dive what to do"
            })
            .on_edit(|s: &mut AppState| &mut s.desktops.viewer.as_mut().unwrap().skydive.input)
            .on_submit(skydive_send)
            .read_only(c.waiting)
            .trailing(submit)
            .build(k);
        col()
            .w_full()
            .h(c.height(narrow))
            .center()
            .child(col().w(width).gap(6.).child(options).child(field))
    }

pub(super) fn activity_panel(
    k: &Kit,
    rows: &[SkydiveActivity],
    width: f32,
    height: f32,
    compact: bool,
    private_chat: bool,
    takeover: bool,
) -> El {
    let mut body = col().w_full().pt(if compact { 4. } else { 12. });
    for (threads, heading, empty) in [
        (false, "Dive", if takeover { "Paused while Nako works" } else { "No pending actions" }),
        (true, "Nako", "No active threads"),
    ] {
        let mut items = rows
            .iter()
            .filter(|item| item.session.is_some() == threads)
            .peekable();
        if private_chat && !threads {
            continue;
        }
        if threads && !private_chat {
            body = body.child(
                el().w_full()
                    .h(1.)
                    .my(if compact { 10. } else { 18. })
                    .fill(k.c.border_base),
            );
        }
        body = body.child(
            text(heading)
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .pl(7.)
                .pb(if compact { 4. } else { 10. }),
        );
        if items.peek().is_none() {
            body = body.child(
                text(empty)
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .padding(7.),
            );
        }
        for (index, item) in items.enumerate() {
            let key = item.session.clone().unwrap_or_else(|| format!("dive-action-{index}"));
            body = body.child(activity_row(k, item, compact).key(key));
        }
    }
    col()
        .key("dive-activity")
        .size(width, height)
        .pl(if compact { 10. } else { 20. })
        .pr(if compact { 10. } else { 5. })
        .scroll(ScrollSpec::default())
        .child(body)
}

fn activity_row(k: &Kit, item: &SkydiveActivity, compact: bool) -> El {
    let thread = item.session.is_some();
    let stacked = thread && !compact;
    let (marker, state) = match item.state {
        SkydiveState::Running => (
            sidebar::dot(k.c.success.icon),
            if thread { "Running" } else { "Now" },
        ),
        SkydiveState::Waiting => (sidebar::dot(k.c.warning.icon), "Waiting"),
        SkydiveState::Queued if thread => (sidebar::dot(k.c.icon_muted), "Queued"),
        SkydiveState::Queued => (icon(&icons::CLOCK, 15.).color(k.c.icon_muted), "Queued"),
        SkydiveState::Recent => (icon(&icons::REFRESH, 14.).color(k.c.icon_muted), "Recent"),
    };
    let label = text(&item.label)
        .font(k.ty.ui)
        .color(if item.state == SkydiveState::Recent {
            k.c.text_muted
        } else {
            k.c.text_base
        });
    let caption = text(state).font(k.ty.small).color(k.c.text_muted);
    let mut line = row()
        .w_full()
        .gap(10.)
        .px(7.)
        .py(if compact { 7. } else { 10. });
    let marker = el().size(16., 18.).center().child(marker);
    line = if stacked {
        line.child(marker).child(
            col()
                .grow(1.)
                .min_w(0.)
                .gap(3.)
                .child(label.wrap().max_lines(2))
                .child(caption),
        )
    } else {
        line.center_y()
            .child(marker)
            .child(label.grow(1.).min_w(0.).truncate())
            .child(caption)
    };
    if let Some(id) = &item.session {
        let id = id.clone();
        line = line
            .child(
                el().size(16., 18.)
                    .center()
                    .child(icon(&icons::EXTERNAL, 14.).color(k.c.icon_muted)),
            )
            .role("button")
            .label(format!("Open chat {}", item.label))
            .focusable(true)
            .radius(8.)
            .hover_fill(k.c.hover)
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                let _ = tx.open_url(&format!("{}/#/c/{id}", s.origin_str()));
            });
    }
    line
}

fn parse_hex_color(raw: &str) -> Color {
    let hex = raw.trim().strip_prefix('#').unwrap_or("");
    if !hex.is_ascii() {
        return Color::srgba_u8(38, 224, 242, 235);
    }
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    if hex.len() == 8
        && let (Some(r), Some(g), Some(b), Some(a)) = (byte(0), byte(2), byte(4), byte(6))
    {
        return Color::srgba_u8(r, g, b, a);
    }
    if hex.len() == 6
        && let (Some(r), Some(g), Some(b)) = (byte(0), byte(2), byte(4))
    {
        return Color::srgba_u8(r, g, b, 235);
    }
    Color::srgba_u8(38, 224, 242, 235)
}

const LUMA_GRID_W: usize = 32;
const LUMA_GRID_H: usize = 18;
type LumaGrid = [u8; LUMA_GRID_W * LUMA_GRID_H];

thread_local! {
    static SNAPSHOT_LUMA: RefCell<Option<((u64, u64), LumaGrid)>> = const { RefCell::new(None) };
}

fn srgb_luma(r: u8, g: u8, b: u8) -> f32 {
    (0.2126 * r as f32 + 0.7152 * g as f32 + 0.0722 * b as f32) / 255.
}

fn sample_rgba_luma(w: u32, h: u32, rgba: &[u8], u0: f32, v0: f32, u1: f32, v1: f32) -> Option<f32> {
    let (w, h) = (w as usize, h as usize);
    if w == 0 || h == 0 || rgba.len() < w.checked_mul(h)?.checked_mul(4)? {
        return None;
    }
    const COLS: usize = 5;
    const ROWS: usize = 3;
    let mut sum = 0.0f32;
    for r in 0..ROWS {
        let tv = (r as f32 + 0.5) / ROWS as f32;
        let v = (v0 + (v1 - v0) * tv).clamp(0., 1.);
        let py = ((v * (h - 1) as f32).round() as usize).min(h - 1);
        for c in 0..COLS {
            let tu = (c as f32 + 0.5) / COLS as f32;
            let u = (u0 + (u1 - u0) * tu).clamp(0., 1.);
            let px = ((u * (w - 1) as f32).round() as usize).min(w - 1);
            let idx = (py * w + px) * 4;
            sum += srgb_luma(rgba[idx], rgba[idx + 1], rgba[idx + 2]);
        }
    }
    Some(sum / (COLS * ROWS) as f32)
}

fn sample_grid_luma(grid: &LumaGrid, u0: f32, v0: f32, u1: f32, v1: f32) -> f32 {
    const COLS: usize = 5;
    const ROWS: usize = 3;
    let mut sum = 0.0f32;
    for r in 0..ROWS {
        let tv = (r as f32 + 0.5) / ROWS as f32;
        let v = (v0 + (v1 - v0) * tv).clamp(0., 1.);
        let py = ((v * (LUMA_GRID_H - 1) as f32).round() as usize).min(LUMA_GRID_H - 1);
        for c in 0..COLS {
            let tu = (c as f32 + 0.5) / COLS as f32;
            let u = (u0 + (u1 - u0) * tu).clamp(0., 1.);
            let px = ((u * (LUMA_GRID_W - 1) as f32).round() as usize).min(LUMA_GRID_W - 1);
            sum += grid[py * LUMA_GRID_W + px] as f32 / 255.;
        }
    }
    sum / (COLS * ROWS) as f32
}

fn snapshot_luma_grid(frame: &Pixels) -> Option<LumaGrid> {
    let sig = frame.signature();
    if let Some(grid) = SNAPSHOT_LUMA.with(|cell| {
        cell.borrow()
            .as_ref()
            .filter(|(cached, _)| *cached == sig)
            .map(|(_, grid)| *grid)
    }) {
        return Some(grid);
    }
    let (w, h, rgba) = frame.to_rgba()?;
    let (w, h) = (w as usize, h as usize);
    if w == 0 || h == 0 || rgba.len() < w.checked_mul(h)?.checked_mul(4)? {
        return None;
    }
    let mut grid = [0u8; LUMA_GRID_W * LUMA_GRID_H];
    for gy in 0..LUMA_GRID_H {
        let v = (gy as f32 + 0.5) / LUMA_GRID_H as f32;
        let py = ((v * (h - 1) as f32).round() as usize).min(h - 1);
        for gx in 0..LUMA_GRID_W {
            let u = (gx as f32 + 0.5) / LUMA_GRID_W as f32;
            let px = ((u * (w - 1) as f32).round() as usize).min(w - 1);
            let idx = (py * w + px) * 4;
            grid[gy * LUMA_GRID_W + gx] =
                (srgb_luma(rgba[idx], rgba[idx + 1], rgba[idx + 2]) * 255.)
                    .round()
                    .clamp(0., 255.) as u8;
        }
    }
    SNAPSHOT_LUMA.with(|cell| {
        *cell.borrow_mut() = Some((sig, grid));
    });
    Some(grid)
}

fn backdrop_is_dark(frame: &Pixels, u0: f32, v0: f32, u1: f32, v1: f32, fallback_dark: bool) -> bool {
    let luma = frame
        .with_rgba(|w, h, rgba| sample_rgba_luma(w, h, rgba, u0, v0, u1, v1))
        .flatten()
        .or_else(|| snapshot_luma_grid(frame).map(|grid| sample_grid_luma(&grid, u0, v0, u1, v1)));
    match luma {
        Some(l) => l < 0.50,
        None => fallback_dark,
    }
}

pub(super) fn annotations_overlay(
    ann: &SkydiveAnnotations,
    frame: &Pixels,
    k: &Kit,
    width: f32,
    height: f32,
) -> El {
    let sx = width / ann.width.max(1) as f32;
    let sy = height / ann.height.max(1) as f32;
    let scale = sx.min(sy);
    let mut shape = Shape::new();
    let mut labels = Vec::new();
    for (idx, item) in ann.items.iter().enumerate() {
        match item {
            SkydiveAnnotation::Stroke {
                color,
                width: stroke_w,
                points,
            } => {
                if points.is_empty() {
                    continue;
                }
                let mut pts: Vec<[f32; 2]> = points
                    .iter()
                    .map(|p| [p.x as f32 * sx, p.y as f32 * sy])
                    .collect();
                if pts.len() == 1 {
                    let [x, y] = pts[0];
                    pts.push([x + 0.01, y]);
                }
                let stroke = (*stroke_w as f32 * scale * 0.82).clamp(1.5, 64.);
                shape = shape.stroke(pts, stroke, parse_hex_color(color).alpha(0.92));
            }
            SkydiveAnnotation::Label {
                color,
                size,
                x,
                y,
                text: label_text,
            } => {
                if label_text.trim().is_empty() {
                    continue;
                }
                let accent = parse_hex_color(color);
                let font_size = (*size as f32 * scale).clamp(11., 22.);
                let line_height = (font_size * 1.32).ceil();
                let pad_l = (font_size * 0.72).clamp(9., 16.);
                let pad_r = (font_size * 0.92).clamp(11., 20.);
                let pad_y = (font_size * 0.48).clamp(5., 10.);
                let dot_size = (font_size * 0.55).clamp(6., 9.);
                let dot_gap = (font_size * 0.58).clamp(6., 10.);
                let radius = (font_size * 0.80).clamp(9., 14.);
                let max_w = (width * 0.46).max(140.).min((width - 8.).max(1.));
                let max_text_w = (max_w - pad_l - pad_r - dot_size - dot_gap).max(24.);
                let raw_w = label_text.chars().count() as f32 * font_size * 0.56;
                let inner_w = raw_w.min(max_text_w).max(24.);
                let est_w = (inner_w + pad_l + pad_r + dot_size + dot_gap).min(max_w);
                let lines = (raw_w / inner_w).ceil().clamp(1., 6.);
                let est_h = lines * line_height + 2. * pad_y;
                let left = (*x as f32 * sx - pad_l).clamp(4., (width - est_w - 4.).max(4.));
                let top = (*y as f32 * sy).clamp(4., (height - est_h - 4.).max(4.));

                let inv_w = 1. / width.max(1.);
                let inv_h = 1. / height.max(1.);
                let dark_glass = backdrop_is_dark(
                    frame,
                    left * inv_w,
                    top * inv_h,
                    (left + est_w) * inv_w,
                    (top + est_h) * inv_h,
                    k.dark,
                );
                let (blur, bg, border_top, border_bottom, shadow, text_color, dot_ring) =
                    if dark_glass {
                        (
                            BackdropBlur::new(14.).saturate(1.9).brightness(0.82),
                            Color::srgba_u8(16, 20, 30, 133),
                            Color::WHITE.alpha(0.32),
                            Color::WHITE.alpha(0.12),
                            Color::BLACK.alpha(0.24),
                            Color::WHITE.alpha(0.96),
                            Color::WHITE.alpha(0.22),
                        )
                    } else {
                        (
                            BackdropBlur::new(14.).saturate(1.9).brightness(1.06),
                            Color::srgba_u8(255, 255, 255, 117),
                            Color::WHITE.alpha(0.82),
                            Color::srgba_u8(15, 23, 42, 41),
                            Color::srgba_u8(15, 23, 42, 36),
                            Color::srgba_u8(15, 23, 42, 240),
                            Color::srgba_u8(15, 23, 42, 31),
                        )
                    };
                let accent_lum = accent.luminance();
                let dot_color = if dark_glass && accent_lum < 0.04 {
                    Color::srgba_u8(226, 232, 240, 245)
                } else if !dark_glass && accent_lum > 0.85 {
                    Color::srgba_u8(100, 116, 139, 240)
                } else {
                    accent.alpha(0.98)
                };

                let mut font = k.ty.ui;
                font.size = font_size;
                font.weight = 500.;
                font.line_height = line_height;
                let dot = el()
                    .h(line_height)
                    .center_y()
                    .child(
                        el().size(dot_size, dot_size)
                            .radius(dot_size / 2.)
                            .fill(dot_color)
                            .border(1., dot_ring),
                    );
                labels.push(
                    row()
                        .key(format!("dive-label-{idx}"))
                        .absolute(left, top)
                        .max_w(max_w)
                        .pl(pad_l)
                        .pr(pad_r)
                        .py(pad_y)
                        .gap(dot_gap)
                        .radius(radius)
                        .continuous_corners()
                        .backdrop_blur(blur)
                        .fill(bg)
                        .border_gradient(1., border_top, border_bottom)
                        .shadow(6., 20., shadow)
                        .child(dot)
                        .child(
                            text(label_text)
                                .font(font)
                                .color(text_color)
                                .max_w(max_text_w)
                                .wrap()
                                .max_lines(6),
                        ),
                );
            }
        }
    }
    let mut layer = el()
        .key("dive-annotations")
        .absolute(0., 0.)
        .size(width, height);
    if !shape.is_empty() {
        layer = layer.child(
            canvas(shape)
                .key("dive-strokes")
                .absolute(0., 0.)
                .size(width, height),
        );
    }
    for label in labels {
        layer = layer.child(label);
    }
    layer
}
