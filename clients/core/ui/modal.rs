use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use rune::{
    Anim, Cursor, Cx, Drag, DragHandler, El, Live, Phase, ScrollSpec, StateAccess, TextStyle,
    Transition, Tx, TxHandler, col, el, row, text,
};
use rune_kit::headless::{Dialog as HeadlessDialog, dialog_focus_shield};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit};

use crate::state::AppState;
use crate::ui::is_phone;

const DEFAULT_WIDTH: f32 = 420.0;
pub const MODAL_PADDING: f32 = 20.0;
const DESKTOP_RADIUS: f32 = 20.0;
const DESKTOP_MARGIN: f32 = 16.0;
const SHEET_TOP_GAP: f32 = 24.0;
const SHEET_MIN_MAX_HEIGHT: f32 = 160.0;
const SHEET_MIN_RADIUS: f32 = 22.0;
const GRABBER_PILL_W: f32 = 36.0;
const GRABBER_PILL_H: f32 = 4.0;
const DISMISS_DRAG_DISTANCE: f32 = 80.0;
const DISMISS_FLICK_VELOCITY: f32 = 350.0;
const DISMISS_FLICK_MIN_DY: f32 = 16.0;
const VELOCITY_EMA_ALPHA: f32 = 0.65;
const MIN_VELOCITY_DT: f64 = 0.004;
const STALE_VELOCITY_DT: f64 = 0.12;
const KEPT_SHEETS: usize = 32;

struct LiveSheet {
    offset: Live<[f32; 2]>,
    scrim_opacity: Live<f32>,
    drag_active: Cell<bool>,
    last_dy: Cell<f32>,
    last_at: Cell<f64>,
    velocity: Cell<f32>,
}

impl LiveSheet {
    fn new() -> Self {
        Self {
            offset: Live::new([0.0, 0.0]),
            scrim_opacity: Live::new(1.0),
            drag_active: Cell::new(false),
            last_dy: Cell::new(0.0),
            last_at: Cell::new(0.0),
            velocity: Cell::new(0.0),
        }
    }

    fn snap_rest(&self) {
        self.offset.snap([0.0, 0.0]);
        self.scrim_opacity.snap(1.0);
    }

    fn set_rest(&self, reduced: bool) {
        if reduced {
            self.snap_rest();
        } else {
            self.offset.set([0.0, 0.0]);
            self.scrim_opacity.set(1.0);
        }
    }
}

thread_local! {
    static SHEETS: RefCell<HashMap<(u64, String), Rc<LiveSheet>>> = RefCell::new(HashMap::new());
}

fn live_sheet(rt_id: u64, key: &str) -> Rc<LiveSheet> {
    let entry_key = (rt_id, key.to_owned());
    SHEETS.with(|map| {
        let mut map = map.borrow_mut();
        if map.len() >= KEPT_SHEETS && !map.contains_key(&entry_key) {
            map.retain(|_, v| Rc::strong_count(v) > 1 || v.drag_active.get());
            if map.len() >= KEPT_SHEETS {
                map.retain(|_, v| v.drag_active.get());
            }
        }
        Rc::clone(
            map.entry(entry_key)
                .or_insert_with(|| Rc::new(LiveSheet::new())),
        )
    })
}

/// Shared modal surface used throughout the app.
///
/// Renders as a centered dialog on desktop widths and a bottom sheet (with grabber,
/// drag-to-dismiss, safe-area and keyboard-inset awareness) on phone widths.
pub struct Modal {
    key: String,
    title: String,
    description: Option<String>,
    width: f32,
    body: Vec<El>,
    footer: Option<El>,
    close_button: bool,
    on_close: Option<TxHandler>,
}

impl Modal {
    pub fn new(key: impl Into<String>, title: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            title: title.into(),
            description: None,
            width: DEFAULT_WIDTH,
            body: Vec::new(),
            footer: None,
            close_button: true,
            on_close: None,
        }
    }

    pub fn description(mut self, description: impl Into<String>) -> Self {
        let text = description.into();
        if !text.trim().is_empty() {
            self.description = Some(text);
        }
        self
    }

    /// Maximum panel width on desktop viewports. Ignored on phone widths where the
    /// modal spans the bottom edge as a full-width sheet.
    pub fn width(mut self, width: f32) -> Self {
        if width.is_finite() && width > 0.0 {
            self.width = width;
        }
        self
    }

    pub fn child(mut self, child: El) -> Self {
        self.body.push(child);
        self
    }

    pub fn footer(mut self, footer: El) -> Self {
        self.footer = Some(footer);
        self
    }

    #[allow(dead_code)]
    pub fn close_button(mut self, shown: bool) -> Self {
        self.close_button = shown;
        self
    }

    #[allow(dead_code)]
    pub fn on_close(mut self, f: impl Fn(&mut AppState) + 'static) -> Self {
        self.on_close = Some(TxHandler::new(move |s: &mut AppState, _: &mut Tx| f(s)));
        self
    }

    pub fn build(mut self, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
        let close = self
            .on_close
            .take()
            .unwrap_or_else(|| TxHandler::new(|s: &mut AppState, _: &mut Tx| s.close_modal()));

        if is_phone(cx) {
            self.build_sheet(k, cx, close, layer);
        } else {
            self.build_dialog(k, cx, close, layer);
        }
    }

    fn build_header(
        &self,
        k: &Kit,
        pad: f32,
        pt: f32,
        pb: f32,
        close: &TxHandler,
        drag: Option<DragHandler>,
    ) -> El {
        let title_font = if self.description.is_some() {
            TextStyle {
                size: k.text_size(15.0),
                tracking: k.text_size(-0.13),
                ..k.ty.ui_medium
            }
            .lh(k.text_size(20.0))
        } else {
            k.ty.ui_medium.lh(k.text_size(18.0))
        };

        let mut title_col = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(
            text(self.title.clone())
                .font(title_font)
                .color(k.c.text_base)
                .wrap()
                .w_full(),
        );
        if let Some(ref desc) = self.description {
            title_col = title_col.child(
                text(desc.clone())
                    .font(k.ty.text_small.lh(k.text_size(18.0)))
                    .color(k.c.text_muted)
                    .wrap()
                    .w_full(),
            );
        }

        let mut header = row()
            .key("header")
            .w_full()
            .px(pad)
            .pt(pt)
            .pb(pb)
            .gap(12.0)
            .items_start()
            .child(title_col);

        if let Some(handler) = drag {
            header = header
                .touch_drag_axis(false)
                .claims_drag_axis(false)
                .on_drag_handler(handler);
        }

        if self.close_button {
            header = header.child(
                IconButton::new(k.glyph.close)
                    .variant(IconButtonVariant::Ghost)
                    .control_size(ControlSize::Regular)
                    .label("Close")
                    .build(k)
                    .key("close")
                    .size(k.text_size(22.0), k.text_size(22.0))
                    .radius(999.0)
                    .mt(-2.0)
                    .mr(-2.0)
                    .on_press_handler(close.clone()),
            );
        }

        header
    }

    fn build_dialog(self, k: &Kit, cx: &Cx<AppState>, close: TxHandler, layer: &mut Vec<El>) {
        let pad = MODAL_PADDING;
        let has_body = !self.body.is_empty();
        let has_footer = self.footer.is_some();
        let reduced = cx.is_reduced_motion();

        let header_pb = match (has_body, has_footer) {
            (true, _) => 14.0,
            (false, true) => 16.0,
            (false, false) => pad,
        };

        let mut panel = col()
            .w_full()
            .max_w(self.width)
            .shrink()
            .min_h(0.0)
            .radius(DESKTOP_RADIUS)
            .fill(k.c.layer_01)
            .child(dialog_focus_shield())
            .child(self.build_header(k, pad, pad, header_pb, &close, None));

        if has_body {
            let body_pb = if has_footer { 6.0 } else { pad };
            panel = panel.child(
                col()
                    .key("body")
                    .w_full()
                    .shrink()
                    .min_h(0.0)
                    .scroll(ScrollSpec {
                        stick_bottom: false,
                    })
                    .child(
                        col()
                            .w_full()
                            .px(pad)
                            .pt(2.0)
                            .pb(body_pb)
                            .children(self.body),
                    ),
            );
        }

        if let Some(footer) = self.footer {
            panel = panel.child(
                row()
                    .key("footer")
                    .w_full()
                    .px(pad)
                    .pt(14.0)
                    .pb(pad)
                    .items_center()
                    .justify_end()
                    .child(footer),
            );
        }

        let mut styled = k.elevate(panel, &k.elevation.overlay);
        let mut scrim = el().fill(k.c.scrim);
        if reduced {
            styled = styled.transition(Transition::none());
            scrim = scrim.transition(Transition::none());
        } else {
            styled = styled.token_motion(k.motion.overlay);
            scrim = scrim.token_motion(k.motion.overlay);
        }

        let mut dialog = HeadlessDialog::new(self.key)
            .open(true)
            .modal(true)
            .click_outside(true)
            .label(self.title)
            .scrim(scrim)
            .layer_box(col().padding(DESKTOP_MARGIN).center())
            .content(styled)
            .on_close_handler(close);
        if let Some(desc) = self.description {
            dialog = dialog.description(desc);
        }
        dialog.build(layer);
    }

    fn build_sheet(self, k: &Kit, cx: &Cx<AppState>, close: TxHandler, layer: &mut Vec<El>) {
        let (_, viewport_h) = cx.window_size();
        let safe = cx.safe_area();
        let safe_top = if safe[0].is_finite() {
            safe[0].max(0.0)
        } else {
            0.0
        };
        let safe_bottom = if safe[2].is_finite() {
            safe[2].max(0.0)
        } else {
            0.0
        };
        let kb = cx.keyboard_inset();
        let kb = if kb.is_finite() { kb.max(0.0) } else { 0.0 };
        let bottom_pad = if kb > 0.0 {
            (safe_bottom - kb).max(0.0)
        } else {
            safe_bottom.max(8.0)
        };
        let max_h = (viewport_h - safe_top - SHEET_TOP_GAP - kb).max(SHEET_MIN_MAX_HEIGHT);
        let reduced = cx.is_reduced_motion();
        let anim: Anim = if reduced {
            Anim::INSTANT
        } else {
            k.motion.disclosure.into()
        };

        let slot = live_sheet(rune::current_runtime_id(), &self.key);
        if !slot.drag_active.get() {
            slot.set_rest(reduced);
        }

        let close_for_drag = close.clone();
        let slot_for_drag = Rc::clone(&slot);
        let drag_handler = DragHandler::from_erased(
            move |state: StateAccess<'_>, d: &mut Drag, tx: &mut Tx| {
                let now = tx.clock();
                match d.phase {
                    Phase::Down => {
                        slot_for_drag.drag_active.set(true);
                        slot_for_drag.last_dy.set(0.0);
                        slot_for_drag.last_at.set(now);
                        slot_for_drag.velocity.set(0.0);
                        slot_for_drag.snap_rest();
                        tx.live_only();
                    }
                    Phase::Move => {
                        let y = d.dy.max(0.0);
                        let dt = now - slot_for_drag.last_at.get();
                        if dt >= MIN_VELOCITY_DT {
                            let inst = (y - slot_for_drag.last_dy.get()) / dt as f32;
                            let prev = slot_for_drag.velocity.get();
                            slot_for_drag.velocity.set(
                                prev * (1.0 - VELOCITY_EMA_ALPHA) + inst * VELOCITY_EMA_ALPHA,
                            );
                            slot_for_drag.last_dy.set(y);
                            slot_for_drag.last_at.set(now);
                        }
                        slot_for_drag.offset.snap([0.0, y]);
                        slot_for_drag
                            .scrim_opacity
                            .snap((1.0 - y / 280.0).clamp(0.15, 1.0));
                        tx.live_only();
                    }
                    Phase::Up if d.cancelled() => {
                        slot_for_drag.drag_active.set(false);
                        slot_for_drag.set_rest(reduced);
                    }
                    Phase::Up => {
                        let y = d.dy.max(0.0);
                        let vel = if now - slot_for_drag.last_at.get() > STALE_VELOCITY_DT {
                            0.0
                        } else {
                            slot_for_drag.velocity.get()
                        };
                        slot_for_drag.drag_active.set(false);
                        let should_dismiss = y >= DISMISS_DRAG_DISTANCE
                            || (vel >= DISMISS_FLICK_VELOCITY && y >= DISMISS_FLICK_MIN_DY);
                        if should_dismiss {
                            slot_for_drag.snap_rest();
                            close_for_drag.call(state, tx);
                        } else {
                            slot_for_drag.set_rest(reduced);
                        }
                    }
                }
            },
        );

        let pad = MODAL_PADDING;
        let radius = k.radius.xl.max(SHEET_MIN_RADIUS);
        let has_body = !self.body.is_empty();
        let has_footer = self.footer.is_some();

        let grabber = row()
            .key(format!("{}-grabber", self.key))
            .w_full()
            .pt(10.0)
            .pb(4.0)
            .center()
            .cursor(Cursor::Grab)
            .touch_drag_axis(false)
            .on_drag_handler(drag_handler.clone())
            .child(
                el().key("pill")
                    .size(GRABBER_PILL_W, GRABBER_PILL_H)
                    .radius(GRABBER_PILL_H * 0.5)
                    .fill(k.c.border_strong)
                    .a11y_hidden(),
            );

        let header_pb = match (has_body, has_footer) {
            (true, _) => 14.0,
            (false, true) => 16.0,
            (false, false) => pad + bottom_pad,
        };

        let mut panel = col()
            .w_full()
            .max_h(max_h)
            .shrink()
            .min_h(0.0)
            .corners([radius, radius, 0.0, 0.0])
            .fill(k.c.layer_01)
            .child(dialog_focus_shield())
            .child(grabber)
            .child(self.build_header(k, pad, 6.0, header_pb, &close, Some(drag_handler)));

        if has_body {
            let body_pb = if has_footer { 6.0 } else { pad + bottom_pad };
            panel = panel.child(
                col()
                    .key("body")
                    .w_full()
                    .shrink()
                    .min_h(0.0)
                    .scroll(ScrollSpec {
                        stick_bottom: false,
                    })
                    .child(
                        col()
                            .w_full()
                            .px(pad)
                            .pt(2.0)
                            .pb(body_pb)
                            .children(self.body),
                    ),
            );
        }

        if let Some(footer) = self.footer {
            panel = panel.child(
                row()
                    .key("footer")
                    .w_full()
                    .px(pad)
                    .pt(14.0)
                    .pb(pad + bottom_pad)
                    .items_center()
                    .justify_end()
                    .child(footer),
            );
        }

        let mut styled = k
            .elevate(panel, &k.elevation.overlay)
            .live_offset(slot.offset.smooth_with(anim));
        let mut scrim = el()
            .fill(k.c.scrim)
            .live_opacity(slot.scrim_opacity.smooth_with(anim));
        if reduced {
            styled = styled.transition(Transition::none());
            scrim = scrim.transition(Transition::none());
        } else {
            styled = styled
                .transition(Transition::offset(0.0, 320.0))
                .transition_motion(anim, anim);
            scrim = scrim
                .transition(Transition::opacity())
                .transition_motion(anim, anim);
        }

        let mut dialog = HeadlessDialog::new(self.key)
            .open(true)
            .modal(true)
            .click_outside(true)
            .label(self.title)
            .scrim(scrim)
            .layer_box(
                col()
                    .w_full()
                    .h_full()
                    .justify_end()
                    .pt(safe_top + SHEET_TOP_GAP)
                    .pb(kb)
                    .clip_soft(0.0),
            )
            .content(styled)
            .on_close_handler(close);
        if let Some(desc) = self.description {
            dialog = dialog.description(desc);
        }
        dialog.build(layer);
    }
}
