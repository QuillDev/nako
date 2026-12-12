use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use rune::{Anim, Cursor, Cx, Drag, El, Key, Live, Phase, Tx, el, icon, row, text};
use rune_kit::Kit;

use crate::icons;
use crate::state::AppState;

const KNOB: f32 = 40.0;
const INSET: f32 = 4.0;
/// How far along the track the knob has to be let go to confirm.
const CONFIRM_AT: f32 = 0.9;

struct LiveSlide {
    offset: Live<[f32; 2]>,
    label_opacity: Live<f32>,
    dragging: Cell<bool>,
}

thread_local! {
    static SLIDES: RefCell<HashMap<u64, Rc<LiveSlide>>> = RefCell::new(HashMap::new());
}

fn live_slide(rt_id: u64) -> Rc<LiveSlide> {
    SLIDES.with(|map| {
        let mut map = map.borrow_mut();
        map.retain(|id, slide| *id == rt_id || Rc::strong_count(slide) > 1);
        Rc::clone(map.entry(rt_id).or_insert_with(|| {
            Rc::new(LiveSlide {
                offset: Live::new([0.0, 0.0]),
                label_opacity: Live::new(1.0),
                dragging: Cell::new(false),
            })
        }))
    })
}

/// Drag the knob to the end of the track to confirm; letting go early springs it back. While
/// `busy` the knob waits at the end. `width` is the track's.
pub fn slide_to_confirm(
    key: &str,
    label: &str,
    busy: bool,
    width: f32,
    k: &Kit,
    cx: &Cx<AppState>,
    on_confirm: impl Fn(&mut AppState) + Clone + 'static,
) -> El {
    let max = (width - KNOB - INSET * 2.0).max(1.0);
    let anim: Anim = if cx.is_reduced_motion() {
        Anim::INSTANT
    } else {
        k.motion.disclosure.into()
    };
    let slide = live_slide(rune::current_runtime_id());
    let rest = move |slide: &LiveSlide, at_end: bool| {
        slide.offset.set([if at_end { max } else { 0.0 }, 0.0]);
        slide.label_opacity.set(if at_end { 0.0 } else { 1.0 });
    };
    if !slide.dragging.get() {
        rest(&slide, busy);
    }

    let mut knob = el()
        .key(key)
        .absolute(INSET, INSET)
        .size(KNOB, KNOB)
        .radius(KNOB / 2.0)
        .center()
        .fill(k.c.bg_accent)
        .role("button")
        .label(label)
        .live_offset(slide.offset.smooth_with(anim))
        .child(icon(&icons::ARROW_RIGHT, 20.0).color(k.c.submit_icon));
    if !busy {
        let held = Rc::clone(&slide);
        let confirm = on_confirm.clone();
        knob = knob
            .focusable(true)
            .cursor(Cursor::Grab)
            .touch_drags_at_once()
            .on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| match d.phase {
                Phase::Down => {
                    held.dragging.set(true);
                    tx.live_only();
                }
                Phase::Move => {
                    let x = d.dx.clamp(0.0, max);
                    held.offset.snap([x, 0.0]);
                    held.label_opacity.snap(1.0 - x / max);
                    tx.live_only();
                }
                Phase::Up => {
                    held.dragging.set(false);
                    let confirmed = !d.cancelled() && d.dx >= max * CONFIRM_AT;
                    rest(&held, confirmed);
                    if confirmed {
                        confirm(s);
                    }
                }
            })
            .on_key(move |s: &mut AppState, ev, _| {
                let pressed = ev.key == Key::Enter || ev.key == Key::Text(" ".into());
                if pressed {
                    on_confirm(s);
                }
                pressed
            });
    }

    row()
        .w(width)
        .h(KNOB + INSET * 2.0)
        .radius(KNOB / 2.0 + INSET)
        .fill(k.c.layer_03)
        .center()
        .pl(KNOB)
        .child(
            text(label)
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .a11y_hidden()
                .live_opacity(slide.label_opacity.smooth_with(anim)),
        )
        .child(knob)
}
