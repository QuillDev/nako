use std::cell::Cell;
use std::time::Duration;

use rune::{
    Color, Cursor, Cx, Drag, El, Key, KeyEvent, Live, MagnifyEvent, Phase, Transition, Tx,
    WheelEvent, el, icon, row, text,
};
use rune_kit::{Kit, Skeleton};

use crate::icons;
use crate::state::{ActiveModal, AppState};
use crate::ui::is_phone;

pub const LIGHTBOX_KEY: &str = "image-lightbox";

const MAX_SCALE: f32 = 8.0;
const ZOOM_STEP: f32 = 2.5;
const KEY_ZOOM_STEP: f32 = std::f32::consts::SQRT_2;
const SWIPE_THRESHOLD: f32 = 70.0;
const PULL_DAMP: f32 = 0.6;
const DRAG_MOVE_THRESHOLD: f32 = 6.0;
const EASE_DURATION: f64 = 0.2;
const MARGIN: f32 = 16.0;
const CORNER_SIZE: f32 = 36.0;
const ARROW_SIZE: f32 = 40.0;
const EDGE_INSET: f32 = 12.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LightboxView {
    pub scale: f32,
    pub x: f32,
    pub y: f32,
}

pub const FIT_VIEW: LightboxView = LightboxView {
    scale: 1.0,
    x: 0.0,
    y: 0.0,
};

#[derive(Clone, Copy, Debug, Default)]
struct Layout {
    viewport: [f32; 2],
    fitted: [f32; 2],
}

#[derive(Clone, Copy, Debug)]
struct Ease {
    from: LightboxView,
    to: LightboxView,
    from_pull: f32,
    start: f64,
    duration: f64,
}

#[derive(Clone, Copy, Debug, Default)]
struct DragSession {
    active: bool,
    moved: bool,
    on_image: bool,
    down_at: [f32; 2],
    last_at: [f32; 2],
}

/// Interactive zoom, pan, and edge-swipe state for the fullscreen image lightbox.
pub struct LightboxState {
    view: LightboxView,
    pull: f32,
    ease: Option<Ease>,
    drag: DragSession,
    layout: Cell<Layout>,
    reduced_motion: Cell<bool>,
    live_offset: Live<[f32; 2]>,
}

impl Default for LightboxState {
    fn default() -> Self {
        Self::new()
    }
}

impl LightboxState {
    pub fn new() -> Self {
        Self {
            view: FIT_VIEW,
            pull: 0.0,
            ease: None,
            drag: DragSession::default(),
            layout: Cell::new(Layout::default()),
            reduced_motion: Cell::new(false),
            live_offset: Live::new([0.0, 0.0]),
        }
    }

    pub fn reset(&mut self) {
        self.view = FIT_VIEW;
        self.pull = 0.0;
        self.ease = None;
        self.drag = DragSession::default();
        self.live_offset.snap([0.0, 0.0]);
    }

    pub fn view(&self) -> LightboxView {
        self.view
    }

    pub fn zoomed(&self) -> bool {
        self.view.scale > 1.001
    }

    pub fn animating(&self) -> bool {
        self.ease.is_some()
    }

    pub fn poll(&mut self, now: f64, tx: &mut Tx) -> bool {
        let Some(ease) = self.ease else {
            return false;
        };
        let elapsed = (now - ease.start).max(0.0);
        let t = if ease.duration <= 0.0 {
            1.0
        } else {
            (elapsed / ease.duration).clamp(0.0, 1.0)
        };
        // Cubic ease-out matching `duration-200 ease-out`.
        let k = (1.0 - (1.0 - t).powi(3)) as f32;
        let layout = self.layout.get();
        let interp = LightboxView {
            scale: ease.from.scale + (ease.to.scale - ease.from.scale) * k,
            x: ease.from.x + (ease.to.x - ease.from.x) * k,
            y: ease.from.y + (ease.to.y - ease.from.y) * k,
        };
        self.view = clamp_view(interp, layout.fitted, layout.viewport);
        self.pull = ease.from_pull * (1.0 - k);
        self.sync_live_offset();
        if t >= 1.0 {
            self.view = clamp_view(ease.to, layout.fitted, layout.viewport);
            self.pull = 0.0;
            self.ease = None;
            self.sync_live_offset();
        } else {
            tx.wake_after(Duration::ZERO);
        }
        true
    }

    fn measure(&self, window: [f32; 2], safe: [f32; 4], natural: [f32; 2]) -> [f32; 4] {
        let avail_w = (window[0] - 2.0 * MARGIN - safe[1] - safe[3]).max(1.0);
        let avail_h = (window[1] - 2.0 * MARGIN - safe[0] - safe[2]).max(1.0);
        let [nw, nh] = [natural[0].max(1.0), natural[1].max(1.0)];
        let fit = (avail_w / nw).min(avail_h / nh).min(1.0);
        let fitted = [nw * fit, nh * fit];
        self.layout.set(Layout {
            viewport: window,
            fitted,
        });
        let clamped = clamp_view(self.view, fitted, window);
        self.live_offset
            .snap([clamped.x + self.pull * PULL_DAMP, clamped.y]);
        let w = fitted[0] * clamped.scale;
        let h = fitted[1] * clamped.scale;
        [(window[0] - w) / 2.0, (window[1] - h) / 2.0, w, h]
    }

    fn sync_live_offset(&self) {
        let layout = self.layout.get();
        let clamped = clamp_view(self.view, layout.fitted, layout.viewport);
        self.live_offset
            .snap([clamped.x + self.pull * PULL_DAMP, clamped.y]);
    }

    fn centred(&self, at: [f32; 2]) -> [f32; 2] {
        let vp = self.layout.get().viewport;
        [at[0] - vp[0] / 2.0, at[1] - vp[1] / 2.0]
    }

    fn hits_image(&self, at: [f32; 2]) -> bool {
        let layout = self.layout.get();
        if layout.fitted[0] <= 0.0 || layout.fitted[1] <= 0.0 {
            return false;
        }
        let v = clamp_view(self.view, layout.fitted, layout.viewport);
        let cx = at[0] - layout.viewport[0] / 2.0 - (v.x + self.pull * PULL_DAMP);
        let cy = at[1] - layout.viewport[1] / 2.0 - v.y;
        cx.abs() <= layout.fitted[0] * v.scale / 2.0 && cy.abs() <= layout.fitted[1] * v.scale / 2.0
    }

    fn apply_immediate(&mut self, next: LightboxView, tx: &mut Tx) -> LightboxView {
        let layout = self.layout.get();
        let clamped = clamp_view(next, layout.fitted, layout.viewport);
        self.ease = None;
        self.view = clamped;
        self.sync_live_offset();
        tx.instant();
        clamped
    }

    fn ease_to(&mut self, target: LightboxView, tx: &mut Tx) {
        let layout = self.layout.get();
        let to = clamp_view(target, layout.fitted, layout.viewport);
        if self.reduced_motion.get() {
            self.pull = 0.0;
            self.apply_immediate(to, tx);
            return;
        }
        self.ease = Some(Ease {
            from: clamp_view(self.view, layout.fitted, layout.viewport),
            to,
            from_pull: self.pull,
            start: tx.clock(),
            duration: EASE_DURATION,
        });
        tx.wake_after(Duration::ZERO);
    }

    pub fn zoom_by(&mut self, factor: f32, tx: &mut Tx) {
        let layout = self.layout.get();
        let base = self.ease.map(|e| e.to).unwrap_or(self.view);
        let to = zoom_at(base, factor, [0.0, 0.0], layout.fitted, layout.viewport);
        self.ease_to(to, tx);
    }

    pub fn fit(&mut self, tx: &mut Tx) {
        self.ease_to(FIT_VIEW, tx);
    }

    fn handle_wheel(&mut self, ev: WheelEvent, tx: &mut Tx) -> bool {
        let layout = self.layout.get();
        if ev.touch {
            // Two-finger touchscreen pan.
            let prev_scale = self.view.scale;
            let next = LightboxView {
                scale: prev_scale,
                x: self.view.x + ev.dx,
                y: self.view.y + ev.dy,
            };
            self.pull = 0.0;
            self.apply_immediate(next, tx);
            tx.live_only();
            return true;
        }
        let speed = if ev.mods.ctrl || ev.mods.cmd {
            0.01
        } else {
            0.002
        };
        let delta = ev.dy.clamp(-180.0, 180.0);
        let factor = (delta * speed).exp();
        let next = zoom_at(
            self.view,
            factor,
            self.centred([ev.x, ev.y]),
            layout.fitted,
            layout.viewport,
        );
        self.pull = 0.0;
        self.apply_immediate(next, tx);
        true
    }

    fn handle_magnify(&mut self, ev: MagnifyEvent, tx: &mut Tx) -> bool {
        let layout = self.layout.get();
        let factor = (1.0 + ev.delta).max(0.01);
        let next = zoom_at(
            self.view,
            factor,
            self.centred([ev.x, ev.y]),
            layout.fitted,
            layout.viewport,
        );
        self.pull = 0.0;
        self.apply_immediate(next, tx);
        true
    }

    fn handle_drag(
        &mut self,
        d: &Drag,
        has_prev: bool,
        has_next: bool,
        tx: &mut Tx,
    ) -> DragOutcome {
        let at = [d.x, d.y];
        match d.phase {
            Phase::Down => {
                tx.focus(LIGHTBOX_KEY, false);
                self.drag = DragSession {
                    active: true,
                    moved: false,
                    on_image: self.hits_image(at),
                    down_at: at,
                    last_at: at,
                };
                self.pull = 0.0;
                DragOutcome::None
            }
            Phase::Move => {
                if !self.drag.active {
                    return DragOutcome::None;
                }
                if !self.drag.moved {
                    let dist =
                        (at[0] - self.drag.down_at[0]).hypot(at[1] - self.drag.down_at[1]);
                    if dist <= DRAG_MOVE_THRESHOLD {
                        return DragOutcome::None;
                    }
                    self.drag.moved = true;
                }
                let dx = at[0] - self.drag.last_at[0];
                let dy = at[1] - self.drag.last_at[1];
                self.drag.last_at = at;
                if dx == 0.0 && dy == 0.0 {
                    return DragOutcome::None;
                }

                let was_animating = self.ease.is_some();
                let v = self.view;
                let wanted_x = if self.pull != 0.0 { v.x } else { v.x + dx };
                let moved = self.apply_immediate(
                    LightboxView {
                        scale: v.scale,
                        x: wanted_x,
                        y: v.y + dy,
                    },
                    tx,
                );
                let blocked = if self.pull != 0.0 {
                    dx
                } else {
                    wanted_x - moved.x
                };
                if blocked != 0.0 || self.pull != 0.0 {
                    self.pull += blocked;
                    if (self.pull > 0.0 && !has_prev) || (self.pull < 0.0 && !has_next) {
                        let cap = SWIPE_THRESHOLD / 2.0;
                        self.pull = self.pull.clamp(-cap, cap);
                    }
                    self.sync_live_offset();
                }
                if !was_animating {
                    tx.live_only();
                }
                DragOutcome::None
            }
            Phase::Up => {
                let session = self.drag;
                self.drag.active = false;
                if self.pull != 0.0 {
                    let pull = self.pull;
                    let step = if !d.cancelled() && pull.abs() >= SWIPE_THRESHOLD {
                        if pull > 0.0 && has_prev {
                            Some(-1)
                        } else if pull < 0.0 && has_next {
                            Some(1)
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    if let Some(delta) = step {
                        self.pull = 0.0;
                        return DragOutcome::Step(delta);
                    }
                    self.ease_to(self.view, tx);
                    return DragOutcome::None;
                }
                if session.moved || d.cancelled() {
                    return DragOutcome::None;
                }
                if d.clicks == 2 {
                    let layout = self.layout.get();
                    if self.zoomed() {
                        self.fit(tx);
                    } else {
                        let to = zoom_at(
                            self.view,
                            ZOOM_STEP,
                            self.centred(at),
                            layout.fitted,
                            layout.viewport,
                        );
                        self.ease_to(to, tx);
                    }
                    return DragOutcome::None;
                }
                if !session.on_image && !self.zoomed() {
                    return DragOutcome::Close;
                }
                DragOutcome::None
            }
        }
    }
}

enum DragOutcome {
    None,
    Close,
    Step(isize),
}

/// Keeps the image covering any viewport edge it overflows, and centered on axes where it fits.
pub fn clamp_view(view: LightboxView, fitted: [f32; 2], viewport: [f32; 2]) -> LightboxView {
    let scale = view.scale.clamp(1.0, MAX_SCALE);
    let max_x = ((fitted[0] * scale - viewport[0]) / 2.0).max(0.0);
    let max_y = ((fitted[1] * scale - viewport[1]) / 2.0).max(0.0);
    LightboxView {
        scale,
        x: view.x.clamp(-max_x, max_x) + 0.0,
        y: view.y.clamp(-max_y, max_y) + 0.0,
    }
}

/// Scales by `factor` while keeping the point under `at` (relative to viewport center) fixed.
pub fn zoom_at(
    view: LightboxView,
    factor: f32,
    at: [f32; 2],
    fitted: [f32; 2],
    viewport: [f32; 2],
) -> LightboxView {
    let next_scale = (view.scale * factor).clamp(1.0, MAX_SCALE);
    let ratio = next_scale / view.scale.max(f32::EPSILON);
    clamp_view(
        LightboxView {
            scale: next_scale,
            x: at[0] - (at[0] - view.x) * ratio,
            y: at[1] - (at[1] - view.y) * ratio,
        },
        fitted,
        viewport,
    )
}

fn floating_circle(
    key: &'static str,
    size: f32,
    glyph: &'static rune::Icon,
    icon_size: f32,
    label: impl Into<String>,
) -> El {
    el().key(key)
        .role("button")
        .label(label)
        .focusable(true)
        .size(size, size)
        .radius(size * 0.5)
        .center()
        .cursor(Cursor::Pointer)
        .fill(Color::BLACK.alpha(0.78))
        .border(1.0, Color::WHITE.alpha(0.16))
        .hover_fill(Color::BLACK.alpha(0.92))
        .child(icon(glyph, icon_size).color(Color::WHITE.alpha(0.92)))
}

pub fn build_lightbox(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let (image, key, index, count, item) = match &s.modal {
        ActiveModal::Lightbox { items, index } => {
            let Some(item) = items.get(*index) else { return };
            (
                s.fetched_images.get(&item.url),
                &item.url,
                *index,
                items.len(),
                Some(item),
            )
        }
        ActiveModal::Attachment(p) => (p.image(), &p.name, p.index, p.count, None),
        _ => return,
    };
    let failed = item.is_some_and(|i| s.failed_images.contains(&i.url));
    let pdf = item.is_none() && count > 1;

    let win = cx.window_size();
    let window = [win.0.max(1.0), win.1.max(1.0)];
    let safe = cx.safe_area();
    let phone = is_phone(cx);
    let reduced = cx.is_reduced_motion() || cx.system_reduced_motion();
    s.lightbox.reduced_motion.set(reduced);

    let has_prev = index > 0;
    let has_next = index + 1 < count;

    let mut scrim = el()
        .key("lightbox-scrim")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .fill(Color::BLACK.alpha(0.85));
    if !reduced {
        scrim = scrim.transition(Transition::opacity()).token_motion(k.motion.overlay);
    }

    let content = if let Some(img) = image.filter(|img| img.error().is_none()) {
        let nat = img
            .size()
            .map(|[w, h]| [w as f32, h as f32])
            .unwrap_or([800.0, 600.0]);
        let [x, y, w, h] = s.lightbox.measure(window, safe, nat);
        let scale = s.lightbox.view().scale;
        let radius = (6.0 * scale).min(18.0);
        let mut pic = el()
            .key(format!("lightbox-image-{key}"))
            .absolute(x, y)
            .size(w, h)
            .radius(radius)
            .clip_rounded(radius)
            .pixels(img.pixels())
            .live_offset(&s.lightbox.live_offset)
            .instant_changes();
        if !s.lightbox.zoomed() {
            pic = pic.cursor(Cursor::ZoomIn);
        }
        pic
    } else if failed || image.is_some() {
        s.lightbox.layout.set(Layout {
            viewport: window,
            fitted: [0.0, 0.0],
        });
        el().key("lightbox-unavailable")
            .w_full()
            .h_full()
            .center()
            .child(
                text("Image unavailable")
                    .font(k.ty.body)
                    .color(Color::WHITE.alpha(0.90)),
            )
    } else {
        s.lightbox.layout.set(Layout {
            viewport: window,
            fitted: [0.0, 0.0],
        });
        let sw = (window[0] * 0.5).clamp(180.0, 480.0);
        let sh = (window[1] * 0.33).clamp(120.0, 300.0);
        el().key("lightbox-loading")
            .w_full()
            .h_full()
            .center()
            .child(
                Skeleton::new()
                    .size(sw, sh)
                    .radius(8.0)
                    .color(Color::WHITE.alpha(0.10))
                    .build(k),
            )
    };

    let mut stage = el()
        .key("lightbox-stage")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .clip_soft(0.0)
        .on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
            match s.lightbox.handle_drag(d, has_prev, has_next, tx) {
                DragOutcome::None => {}
                DragOutcome::Close => s.close_modal(),
                DragOutcome::Step(delta) => s.step_lightbox(delta),
            }
        })
        .on_wheel(|s: &mut AppState, ev: WheelEvent, tx: &mut Tx| s.lightbox.handle_wheel(ev, tx))
        .on_magnify(|s: &mut AppState, ev: MagnifyEvent, tx: &mut Tx| {
            s.lightbox.handle_magnify(ev, tx)
        })
        .child(content);

    if s.lightbox.zoomed() {
        stage = stage.cursor(if s.lightbox.drag.active {
            Cursor::Grabbing
        } else {
            Cursor::Grab
        });
    }

    let top_inset = EDGE_INSET + safe[0];
    let right_inset = EDGE_INSET + safe[1];

    let mut top_right = row()
        .key("lightbox-top-right")
        .pin(None, Some(top_inset), Some(right_inset), None)
        .gap(8.0)
        .center_y();

    if s.viewed_file_url().is_some_and(|url| s.chat_files.has(url)) {
        top_right = top_right.child(
            floating_circle(
                "show-in-chat",
                CORNER_SIZE,
                &icons::MESSAGE_SQUARE,
                16.0,
                "Show in chat",
            )
            .on_press_tx(AppState::show_in_chat),
        );
    }
    if let Some(item) = item.filter(|_| !failed) {
        let dl_url = item.url.clone();
        let dl_name = item.name.clone();
        top_right = top_right.child(
            floating_circle(
                "lightbox-download",
                CORNER_SIZE,
                &icons::ARROW_DOWN_TO_LINE,
                16.0,
                format!("Download {}", item.name),
            )
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.download_lightbox_image(dl_url.clone(), dl_name.clone(), tx);
            }),
        );
    }

    if matches!(&s.modal, ActiveModal::Attachment(p) if p.downloadable()) {
        top_right = top_right.child(
            floating_circle(
                "lightbox-download",
                CORNER_SIZE,
                &icons::ARROW_DOWN_TO_LINE,
                16.0,
                "Download",
            )
            .on_press_tx(|s: &mut AppState, tx| s.save_preview(tx)),
        );
    }
    top_right = top_right.child(
        floating_circle("lightbox-close", CORNER_SIZE, &icons::CLOSE, 16.0, "Close")
            .on_press(|s: &mut AppState| s.close_modal()),
    );

    let mut root = el()
        .key(LIGHTBOX_KEY)
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .focusable(true)
        .no_focus_ring()
        .modal_tx(false, |s: &mut AppState, _| s.close_modal())
        .on_wheel(|_: &mut AppState, _, _| true)
        .on_key(move |s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
            let bare = !ev.mods.cmd && !ev.mods.ctrl && !ev.mods.alt && !ev.mods.logo;
            match &ev.key {
                Key::Escape => {
                    s.close_modal();
                    true
                }
                Key::Left if has_prev => {
                    s.step_lightbox(-1);
                    true
                }
                Key::Right if has_next => {
                    s.step_lightbox(1);
                    true
                }
                Key::Text(t) if bare && t == "0" => {
                    s.lightbox.fit(tx);
                    true
                }
                Key::Text(t) if bare && (t == "+" || t == "=") => {
                    s.lightbox.zoom_by(KEY_ZOOM_STEP, tx);
                    true
                }
                Key::Text(t) if bare && (t == "-" || t == "_") => {
                    s.lightbox.zoom_by(1.0 / KEY_ZOOM_STEP, tx);
                    true
                }
                Key::Command(c) if !ev.mods.alt => match c {
                    '=' | '+' => {
                        s.lightbox.zoom_by(KEY_ZOOM_STEP, tx);
                        true
                    }
                    '-' | '_' => {
                        s.lightbox.zoom_by(1.0 / KEY_ZOOM_STEP, tx);
                        true
                    }
                    '0' => {
                        s.lightbox.fit(tx);
                        true
                    }
                    _ => false,
                },
                _ => false,
            }
        })
        .child(scrim)
        .child(stage);

    if pdf {
        root = root.child(
            row()
                .pin(Some(EDGE_INSET + safe[3]), Some(top_inset), None, None)
                .h(CORNER_SIZE)
                .px(14.0)
                .center_y()
                .radius(CORNER_SIZE / 2.0)
                .fill(Color::BLACK.alpha(0.78))
                .child(
                    text(format!("{} / {count}", index + 1))
                        .font(k.ty.ui)
                        .color(Color::WHITE),
                ),
        );
    }
    if (!phone || pdf) && count > 1 {
        let mid_y = if phone {
            window[1] - safe[2] - ARROW_SIZE - EDGE_INSET
        } else {
            ((window[1] - ARROW_SIZE) / 2.0).max(top_inset + CORNER_SIZE + 8.0)
        };
        if has_prev {
            root = root.child(
                floating_circle(
                    "lightbox-prev",
                    ARROW_SIZE,
                    &icons::CHEVRON_LEFT,
                    20.0,
                    if pdf { "Previous page" } else { "Previous image" },
                )
                .absolute(EDGE_INSET + safe[3], mid_y)
                .on_press(|s: &mut AppState| s.step_lightbox(-1)),
            );
        }
        if has_next {
            root = root.child(
                floating_circle(
                    "lightbox-next",
                    ARROW_SIZE,
                    &icons::CHEVRON_RIGHT,
                    20.0,
                    if pdf { "Next page" } else { "Next image" },
                )
                .pin(None, Some(mid_y), Some(EDGE_INSET + safe[1]), None)
                .on_press(|s: &mut AppState| s.step_lightbox(1)),
            );
        }
    }

    root = root.child(top_right);
    layer.push(root);
}

#[cfg(test)]
mod tests {
    use super::{FIT_VIEW, LightboxView, MAX_SCALE, clamp_view, zoom_at};

    #[test]
    fn clamp_view_centers_fitting_axes_and_bounds_overflowing_axes() {
        let fitted = [500.0, 400.0];
        let viewport = [1000.0, 800.0];

        // At 1x fit (smaller than viewport), any pan snaps back to center.
        assert_eq!(
            clamp_view(
                LightboxView {
                    scale: 0.5,
                    x: 120.0,
                    y: -80.0,
                },
                fitted,
                viewport
            ),
            FIT_VIEW
        );

        // At 3x zoom: image is 1500x1200 in a 1000x800 viewport -> max pan is 250x200.
        assert_eq!(
            clamp_view(
                LightboxView {
                    scale: 3.0,
                    x: 400.0,
                    y: -350.0,
                },
                fitted,
                viewport
            ),
            LightboxView {
                scale: 3.0,
                x: 250.0,
                y: -200.0,
            }
        );

        // Scale above MAX_SCALE clamps to MAX_SCALE.
        let capped = clamp_view(
            LightboxView {
                scale: 20.0,
                x: 0.0,
                y: 0.0,
            },
            fitted,
            viewport,
        );
        assert_eq!(capped.scale, MAX_SCALE);
    }

    #[test]
    fn zoom_at_keeps_anchor_point_fixed_and_clamps_back_to_fit() {
        let fitted = [1000.0, 800.0];
        let viewport = [1000.0, 800.0];
        // Zoom 2x around (100, -50) relative to viewport center:
        // that point moves to x = 100 - (100 - 0)*2 = -100, y = -50 - (-50 - 0)*2 = +50.
        let zoomed = zoom_at(FIT_VIEW, 2.0, [100.0, -50.0], fitted, viewport);
        assert_eq!(
            zoomed,
            LightboxView {
                scale: 2.0,
                x: -100.0,
                y: 50.0,
            }
        );

        // Zooming back out by 0.5x returns cleanly to fit at origin.
        let back = zoom_at(zoomed, 0.5, [100.0, -50.0], fitted, viewport);
        assert_eq!(back, FIT_VIEW);
    }
}
