//! The local dive overlay: a dot at the top of the screen that listens, works and asks.

use crate::desktop_viewer::skydive::annotations_overlay;
use nako_client_backend_types::overlay::{self, OVERLAY};
use nako_client_contracts::{SkydiveAnnotation, SkydiveAnnotations, SkydiveNeed, SkydiveNeedKind, SkydiveNoticeKind, SkydivePoint, SkydiveTask as Task, SkydiveTaskState as TaskState};
use nako_client_state::AppState;
use nako_client_state::local_dive::{Overlay, Shown};
use nako_client_ui_common::icons;
use nako_rune_ui::theme::{nako_kit, rgb};
use rune::{
    Align, AnimExt, Color, Curve, Cx, DisplayTarget, Easing, El, KeyPolicy, LineCap, Live, LiveShape,
    LoopSpec, OverlayHandle, OverlayInput, OverlayOptions, OverlayPlacement, OverlaySpec, Pixels,
    PointerEdgePolicy, ScreenEdge, Shape, Spring, SurfaceFit, TextEdit, TextStyle, Transition, Tx, canvas, canvas_live, col, el, icon, row,
    text,
};
use rune_kit::{Kit, TextInput};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const SIZE: (f32, f32) = (560.0, 360.0);
const DOT: f32 = 40.0;
/// Where the first card starts, 8 points under the dot.
const TOP: f32 = 57.0;
/// Text inset of the cards, and the height of the round stop button.
const INSET: f32 = 16.0;
const STOP: f32 = 22.0;
/// Middle of the first line and the step between lines. The stop button centers on the
/// first line and on the corner, so the corner's radius is that same distance.
const LINE: f32 = 22.0;
/// The need card's controls, their distance to its edge and the inset of their text.
const CONTROL: f32 = 32.0;
const EDGE: f32 = 12.0;
const LABEL: f32 = 14.0;
const PILL: f32 = 240.0;
/// Waveform bars on each side of Nako.
const BARS: usize = 12;
const WAVE: f32 = 216.0;
const WAVE_SECONDS: f64 = 1.0 / 60.0;
const WORD_GAP: f32 = 3.64;
const MAX_LINE: f32 = 460.0;
const CHIP_SECONDS: f64 = 1.7;
const RESULT_SECONDS: f64 = 6.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Listening,
    Speaking,
    Working,
    /// OpenAI is reviewing the next action.
    Checking,
    /// One action didn't run. The call goes on.
    Skipped,
    /// Dive acted before the owner asked for anything.
    Unheard,
    /// A safety check refused the action.
    Blocked,
    /// Nako couldn't answer what Dive asked.
    Unanswered,
    Asking,
    Answering,
    Done,
}

#[derive(Default)]
pub struct LocalDive {
    /// Nako's threads on this call, oldest first.
    pub tasks: Vec<Task>,
    /// The list under the dot is open.
    pub listing: bool,
    pub phase: Phase,
    pub muted: bool,
    pub chip: Option<String>,
    pub request: String,
    pub step: String,
    pub question: [String; 2],
    pub answer: String,
    pub result: String,
    /// Current mic level, 0 to 1.
    pub level: f32,
    /// The mic level the bars show, which trails the real one.
    heard: f32,
    drawn: f64,
    chip_until: f64,
    result_until: f64,
    last: Option<Shown>,
    answer_seen: Option<String>,
    failed_until: f64,
    wave: LiveShape,
    ring: Option<Live<[f32; 2]>>,
}

impl LocalDive {
    fn set_muted(&mut self, muted: bool, tx: &mut Tx) {
        self.muted = muted;
        self.chip = Some(if muted { "Muted" } else { "Listening" }.into());
        self.chip_until = tx.clock() + CHIP_SECONDS;
        tx.wake_at(self.chip_until);
    }

    /// Follows the call. Returns whether the view has to be drawn again.
    pub fn follow(&mut self, shown: Shown, tx: &mut Tx) -> bool {
        self.level = shown.level;
        if self.last.as_ref().is_some_and(|last| Shown { level: last.level, ..shown.clone() } == *last)
        {
            return false;
        }
        let before = self.last.replace(shown.clone()).unwrap_or_default();
        tx.animated();
        self.tasks.clone_from(&shown.tasks);
        self.listing &= !self.tasks.is_empty();
        if shown.starting || shown.ended.is_some() {
            self.muted = false;
            self.answer_seen = None;
            if let Some(notice) = shown.notice.filter(|n| n.kind == SkydiveNoticeKind::Blocked) {
                self.request = "Safety check blocked this".into();
                self.step = fit(&notice.text, 13.0);
                self.chip = None;
                self.enter(Phase::Blocked);
                return true;
            }
            self.enter(Phase::Listening);
            self.chip = Some(shown.ended.map_or("Connecting…".into(), |reason| fit(&reason, 12.0)));
            self.chip_until = f64::INFINITY;
            return true;
        }
        if before.starting || before.ended.is_some() || shown.muted != self.muted {
            self.set_muted(shown.muted, tx);
        }
        self.request.clear();
        if shown.answer != self.answer_seen {
            self.answer_seen = shown.answer.clone();
            if let Some(answer) = &shown.answer {
                self.result = fit(answer, 13.0);
                self.result_until = tx.clock() + RESULT_SECONDS;
                tx.wake_at(self.result_until);
            }
        }
        let failed = |shown: &Shown| shown.question.as_ref().is_some_and(|q| q.failed);
        if failed(&shown) && !failed(&before) {
            self.failed_until = tx.clock() + RESULT_SECONDS;
            tx.wake_at(self.failed_until);
        }
        let phase = if shown.speaking && !shown.muted {
            Phase::Speaking
        } else if let Some(notice) = &shown.notice {
            self.step = fit(&notice.text, 13.0);
            match notice.kind {
                SkydiveNoticeKind::Checking => Phase::Checking,
                SkydiveNoticeKind::Skipped => Phase::Skipped,
                SkydiveNoticeKind::Unheard => Phase::Unheard,
                SkydiveNoticeKind::Blocked => Phase::Blocked,
            }
        } else if shown.answer.is_some() && tx.clock() < self.result_until {
            Phase::Done
        } else if let Some(question) = shown.question.as_ref().filter(|q| !q.failed || tx.clock() < self.failed_until) {
            if question.failed {
                self.request = "Nako couldn’t answer".into();
                self.step = "Open the chat in Portal to see why".into();
                Phase::Unanswered
            } else {
                self.request = fit(&question.text, 13.0);
                self.step = "Asking Nako…".into();
                Phase::Working
            }
        } else if let Some(step) = &shown.step {
            self.step = fit(step, 13.0);
            Phase::Working
        } else {
            Phase::Listening
        };
        if phase != self.phase {
            self.enter(phase);
        }
        // The card opens where the label sits.
        if phase != Phase::Listening && !(phase == Phase::Speaking && self.request.is_empty()) {
            self.chip = None;
        }
        true
    }

    /// Moves to `phase`, closing or opening the ring from where it is.
    pub fn enter(&mut self, phase: Phase) {
        let span = [0.0, if matches!(phase, Phase::Working | Phase::Checking) { 0.28 } else { 1.0 }];
        match (&self.ring, phase) {
            (_, Phase::Listening | Phase::Speaking | Phase::Answering) => self.ring = None,
            (Some(ring), _) => {
                ring.set(span);
            }
            (None, _) => self.ring = Some(Live::new(span)),
        }
        self.phase = phase;
    }

    fn open(&self) -> bool {
        matches!(self.phase, Phase::Speaking | Phase::Answering)
    }

    fn poll(&mut self, now: f64, tx: &mut Tx) -> bool {
        if self.open() {
            self.draw_wave(now);
            tx.wake_after(Duration::from_secs_f64(WAVE_SECONDS));
        }
        if self.phase == Phase::Done && self.result_until > 0.0 && now >= self.result_until {
            self.result_until = 0.0;
            self.enter(Phase::Listening);
            // Lets the next update pick the phase again.
            self.last = None;
            tx.animated();
            return true;
        }
        if self.phase == Phase::Unanswered && self.failed_until > 0.0 && now >= self.failed_until {
            self.failed_until = 0.0;
            // Keeps the failure on record, so the next update doesn't show it again.
            let step = self.last.as_ref().and_then(|last| last.step.clone());
            self.request.clear();
            self.step = step.as_deref().map(|step| fit(step, 13.0)).unwrap_or_default();
            self.enter(if step.is_some() { Phase::Working } else { Phase::Listening });
            tx.animated();
            return true;
        }
        if self.chip.is_some() && now >= self.chip_until {
            self.chip = None;
            tx.animated();
            return true;
        }
        false
    }

    /// The bars stay put and bounce with the voice, tallest beside Nako.
    fn draw_wave(&mut self, now: f64) {
        // Quick to rise and slower to fall, like a voice meter.
        let settle = if self.level > self.heard { 0.04 } else { 0.13 };
        let passed = (now - self.drawn).max(0.0) as f32;
        self.drawn = now;
        self.heard += (self.level - self.heard) * (1.0 - (-passed / settle).exp());
        let heard = self.heard;
        self.wave.update(|mut shape| {
            for bar in 0..BARS {
                let out = bar as f32 / BARS as f32;
                // Each bar has its own pace, so they never move as one block.
                let pace = 7.0 + (bar * 5 % 7) as f64;
                let bounce = 0.62 + 0.38 * (now * pace + bar as f64 * 1.7).sin() as f32;
                let height = 4.0 + 18.0 * heard * bounce * (1.0 - 0.7 * out * out);
                let color = rgb(0xf9a8d4).alpha((0.4 + 0.55 * heard) * (1.0 - 0.6 * out));
                for side in [-1.0, 1.0] {
                    let x = WAVE / 2.0 + side * (23.0 + out * 87.0) - 2.0;
                    shape = shape.rounded_rect([x, 11.5 - height / 2.0, 4.0, height], 2.0, color);
                }
            }
            shape
        });
    }
}

pub fn spec() -> OverlaySpec<LocalDive> {
    OverlaySpec::new("local-dive", SIZE, view)
        .options(OverlayOptions {
            display: DisplayTarget::UnderPointer,
            follow_pointer: true,
            placement: Some(OverlayPlacement::Edge {
                edge: ScreenEdge::Top,
                margin: 0.0,
                align: Align::Center,
                inset: 0.0,
            }),
            input: OverlayInput::Regions,
            exclude_from_capture: true,
            keys: KeyPolicy::None,
            ..Default::default()
        })
        .srgb_blend(true)
        .poll(|s, now, tx| s.poll(now, tx))
        .scenes(SCENES)
}

/// The tag that rides on the pointer while Dive has it.
#[derive(Default)]
pub struct Pointer {
    driving: bool,
}

pub fn pointer_spec() -> OverlaySpec<Pointer> {
    OverlaySpec::new("local-dive-pointer", (72.0, 40.0), pointer)
        .options(OverlayOptions {
            display: DisplayTarget::UnderPointer,
            follow_pointer: true,
            placement: Some(OverlayPlacement::FollowPointer { offset: (-4.0, -4.0) }),
            input: OverlayInput::None,
            exclude_from_capture: true,
            keys: KeyPolicy::None,
            ..Default::default()
        })
        .pointer_edge(PointerEdgePolicy::AllowOverflow)
        .srgb_blend(true)
        .scenes(&[("driving", |s| s.driving = true)])
}

fn pointer(s: &Pointer, _: &mut Cx<Pointer>) -> El {
    let root = el().w_full().h_full();
    if !s.driving {
        return root;
    }
    let tag = row()
        .absolute(17.0, 17.0)
        .px(5.0)
        .py(1.0)
        .radius(5.0)
        .fill(rgb(0xdb2777))
        .child(text("Dive").font(TextStyle::new(10.0, 500.0)).color(Color::WHITE).nowrap());
    root.child(
        el().key("pointer")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .origin(0.1, 0.1)
            .child(el().absolute(1.5, 1.5).child(icon(&icons::CURSOR_NAKO, 16.0)))
            .child(tag)
            .transition(Transition::scale(0.7).combined(Transition::opacity()))
            .transition_motion(Curve::from(Spring::from_omega_zeta(22.0, 0.8)), fade(0.2)),
    )
}

/// Dive's marks, over the display it controls.
pub struct Drawings {
    shown: Option<SkydiveAnnotations>,
    kit: Kit,
}

impl Default for Drawings {
    fn default() -> Self {
        // Nothing here knows what is behind a label, so it always gets the dark style.
        Self { shown: None, kit: nako_kit(true) }
    }
}

pub fn drawings_spec() -> OverlaySpec<Drawings> {
    OverlaySpec::new("local-dive-drawings", (1280.0, 720.0), drawings)
        .options(OverlayOptions {
            display: DisplayTarget::Primary,
            placement: Some(OverlayPlacement::FullScreen),
            input: OverlayInput::None,
            // Dive checks its own marks in the next frame.
            exclude_from_capture: false,
            keys: KeyPolicy::None,
            ..Default::default()
        })
        .srgb_blend(true)
        .scenes(&[("drawn", |s| {
            let points = [(150.0, 220.0), (233.0, 480.0), (15.0, 320.0), (285.0, 320.0), (67.0, 480.0), (150.0, 220.0)];
            s.shown = Some(SkydiveAnnotations {
                width: 1280,
                height: 720,
                items: vec![
                    SkydiveAnnotation::Stroke {
                        color: "#ffd926eb".into(),
                        width: 8.0,
                        points: points.map(|(x, y)| SkydivePoint { x, y }).into(),
                    },
                    SkydiveAnnotation::Label {
                        color: "#40bffff2".into(),
                        size: 24.0,
                        x: 420.0,
                        y: 300.0,
                        text: "Click Export here".into(),
                    },
                ],
            });
        })])
}

fn drawings(s: &Drawings, cx: &mut Cx<Drawings>) -> El {
    let root = el().w_full().h_full();
    let Some(shown) = &s.shown else { return root };
    let (width, height) = cx.window_size();
    root.child(annotations_overlay(shown, &Pixels::default(), &s.kit, width, height))
}

fn sample(s: &mut LocalDive, tasks: &[(&str, TaskState)]) {
    s.tasks = tasks
        .iter()
        .map(|(label, state)| Task { session: (*label).into(), label: (*label).into(), state: *state })
        .collect();
}

const SCENES: &[(&str, fn(&mut LocalDive))] = &[
    ("asking", |s| {
        s.enter(Phase::Working);
        s.request = "What did we decide about the launch date?".into();
        s.step = "Asking Nako…".into();
    }),
    ("unanswered", |s| {
        s.enter(Phase::Unanswered);
        s.request = "Nako couldn’t answer".into();
        s.step = "Open the chat in Portal to see why".into();
    }),
    ("task", |s| {
        s.enter(Phase::Working);
        s.step = "Click".into();
        sample(s, &[("Pull last month’s sales numbers", TaskState::Running)]);
    }),
    ("tasks", |s| {
        s.enter(Phase::Working);
        s.step = "Type text".into();
        s.listing = true;
        sample(s, &[
            ("Pull last month’s sales numbers", TaskState::Running),
            ("Find the launch thread in Slack", TaskState::Running),
            ("Draft the reply to Alex", TaskState::Done),
        ]);
    }),
    ("needs-you", |s| {
        s.listing = true;
        sample(s, &[
            ("Pull last month’s sales numbers", TaskState::Running),
            ("Send the invoice to Alex", TaskState::Waiting),
            ("Find the launch thread in Slack", TaskState::Failed),
        ]);
    }),
    ("listening", |_| {}),
    ("speech", |s| {
        s.enter(Phase::Speaking);
        s.request = "Nako, total the Q3 column and paste it".into();
        s.level = 0.9;
        s.draw_wave(1.0);
    }),
    ("working", |s| {
        s.enter(Phase::Working);
        s.request = "Nako, total the Q3 column and paste it into my notes".into();
        s.step = "Finding the Q3 column".into();
    }),
    ("checking", |s| {
        s.enter(Phase::Checking);
        s.request = "Send the invoice to Alex".into();
        s.step = "Safety check…".into();
    }),
    ("skipped", |s| {
        s.enter(Phase::Skipped);
        s.request = "Send the invoice to Alex".into();
        s.step = "Skipped a click. Lost sight of the screen for a moment".into();
    }),
    ("unheard", |s| {
        s.enter(Phase::Unheard);
        s.step = "Didn’t hear a request from you yet".into();
    }),
    ("blocked", |s| {
        s.enter(Phase::Blocked);
        s.request = "Safety check blocked this".into();
        s.step = "Sending a payment needs you to do it yourself".into();
    }),
    ("question", |s| {
        s.enter(Phase::Asking);
        s.question = [
            "Q3 has two totals, with tax and without.".into(),
            "Which one goes in your notes?".into(),
        ];
    }),
    ("answer", |s| {
        s.enter(Phase::Answering);
        s.question = [
            "Q3 has two totals, with tax and without.".into(),
            "Which one goes in your notes?".into(),
        ];
        s.answer = "Without tax".into();
        s.level = 0.7;
        s.draw_wave(1.0);
    }),
    ("done", |s| {
        s.enter(Phase::Done);
        s.result = "The 14th. Alex confirmed it in the launch channel".into();
    }),
    ("muted-working", |s| {
        s.muted = true;
        s.enter(Phase::Working);
        s.step = "Type text".into();
        sample(s, &[("Pull last month’s sales numbers", TaskState::Running), ("Find the launch thread in Slack", TaskState::Running)]);
    }),
    ("muted", |s| {
        s.muted = true;
        s.chip = Some("Muted".into());
        s.chip_until = f64::INFINITY;
    }),
];

fn body() -> TextStyle {
    TextStyle::new(13.0, 400.0)
}

fn width(line: &str) -> f32 {
    rune::text::measure(line, &[], body(), None).0
}

fn words_width(line: &str) -> f32 {
    let count = line.split_whitespace().count();
    line.split_whitespace().map(width).sum::<f32>() + count.saturating_sub(1) as f32 * WORD_GAP
}

/// One line that fits the overlay, cut at a word.
fn fit(line: &str, size: f32) -> String {
    let line = line.lines().find(|line| !line.trim().is_empty()).unwrap_or_default().trim();
    let wide = |line: &str| rune::text::measure(line, &[], TextStyle::new(size, 400.0), None).0 > MAX_LINE;
    if !wide(line) {
        return line.to_owned();
    }
    let mut end = line.len();
    while end > 0 && wide(&format!("{}…", &line[..end])) {
        end = line[..end].trim_end().rfind(char::is_whitespace).unwrap_or(0);
    }
    if end == 0 {
        return line.chars().take(40).chain(['…']).collect();
    }
    format!("{}…", line[..end].trim_end())
}

fn app(f: impl FnOnce(&mut AppState, &mut Tx) + Send + 'static) {
    if let Some(app) = nako_client_state::runtime::app_handle() {
        app.update(f);
    }
}

struct Floating {
    dive: OverlayHandle<LocalDive>,
    need: OverlayHandle<NeedCard>,
    visible: Arc<AtomicBool>,
    needed: Arc<AtomicBool>,
}

impl overlay::Overlay for Floating {
    fn let_go(&self, done: Box<dyn FnOnce() + Send>) {
        // Also while hidden, so a card that opens meanwhile lets clicks through too.
        self.need.set_input(OverlayInput::None);
        if !self.visible.load(Ordering::Relaxed) {
            return done();
        }
        self.dive.set_input(OverlayInput::None);
        if !self.needed.load(Ordering::Relaxed) {
            return self.dive.after_committed(move |_, _, _| done());
        }
        let need = self.need.clone();
        self.dive.after_committed(move |_, _, _| need.after_committed(move |_, _, _| done()));
    }

    fn guarded(&self) -> bool {
        self.needed.load(Ordering::Relaxed)
    }

    fn typing(&self) -> bool {
        self.needed.load(Ordering::Relaxed) && TYPING.load(Ordering::Relaxed)
    }

    fn take_back(&self) {
        self.dive.set_input(OverlayInput::Regions);
        self.need.set_input(OverlayInput::Regions);
    }
}

/// Shows, follows and hides the overlay as the call goes.
pub fn overlay(
    dive: OverlayHandle<LocalDive>,
    pointer: OverlayHandle<Pointer>,
    drawings: OverlayHandle<Drawings>,
    need: OverlayHandle<NeedCard>,
) -> Overlay {
    let visible = Arc::new(AtomicBool::new(false));
    let needed = Arc::new(AtomicBool::new(false));
    let _ = OVERLAY.set(Box::new(Floating {
        dive: dive.clone(),
        need: need.clone(),
        visible: visible.clone(),
        needed: needed.clone(),
    }));
    let fade = Duration::from_millis(200);
    Box::new(move |mut shown| {
        let driving = shown.as_ref().is_some_and(|shown| shown.driving);
        pointer.update_if(move |s, tx| {
            tx.animated();
            std::mem::replace(&mut s.driving, driving) != driving
        });
        let drawn = shown.as_mut().and_then(|shown| shown.drawings.take());
        drawings.update_if(move |s, _| {
            let changed = s.shown != drawn;
            s.shown = drawn;
            changed
        });
        let first = shown.as_ref().and_then(|shown| shown.needs.first().cloned());
        let more = shown.as_ref().map_or(0, |shown| shown.needs.len().saturating_sub(1));
        let task = first.as_ref().and_then(|need| shown.as_ref()?.tasks.iter().find(|t| t.session == need.session));
        let label = task.map(|task| task.label.clone()).unwrap_or_default();
        let open = first.is_some();
        if let Some(first) = first {
            need.update_if(move |s, tx| s.follow(first, label, more, tx));
        }
        if needed.swap(open, Ordering::Relaxed) != open {
            if open {
                need.fade_in(fade);
            } else {
                TYPING.store(false, Ordering::Relaxed);
                need.fade_out(fade);
            }
        }
        match shown {
            Some(shown) => {
                let need = need.clone();
                dive.update_if(move |s, tx| {
                    let changed = s.follow(shown, tx);
                    let top = TOP + card_size(s).map_or(0.0, |(_, h)| h + 8.0);
                    need.update_if(move |s, _| std::mem::replace(&mut s.top, top) != top);
                    changed
                });
                if !visible.swap(true, Ordering::Relaxed) {
                    dive.fade_in(fade);
                    // Up front, so its window never appears in the middle of an input batch.
                    pointer.fade_in(fade);
                    drawings.fade_in(fade);
                }
            }
            None => {
                if visible.swap(false, Ordering::Relaxed) {
                    dive.fade_out(fade);
                    pointer.fade_out(fade);
                    drawings.fade_out(fade);
                }
            }
        }
    })
}

fn fade(seconds: f32) -> Curve {
    Curve::tween(seconds, Easing::EASE_OUT)
}

fn view(s: &LocalDive, _: &mut Cx<LocalDive>) -> El {
    let center = SIZE.0 / 2.0;
    let mut root = el().w_full().h_full();
    if let Some(card) = card(s) {
        root = root.child(card);
    }
    if let Some(label) = &s.chip {
        let w = rune::text::measure(label, &[], TextStyle::new(12.0, 400.0), None).0 + 20.0;
        root = root.child(
            row()
                .key(label.clone())
                .absolute(center - w / 2.0, TOP)
                .size(w, 26.0)
                .center()
                .radius(13.0)
                .fill(rgb(0x111114))
                .border(1.0, Color::WHITE.alpha(0.14))
                .shadow(6.0, 20.0, Color::BLACK.alpha(0.4))
                .child(text(label.clone()).font(TextStyle::new(12.0, 400.0)).color(rgb(0x8e8e99)))
                .transition(Transition::offset(0.0, -4.0).combined(Transition::opacity()))
                .transition_motion(fade(0.25), fade(0.3)),
        );
    }
    if !s.tasks.is_empty() {
        let needed = s.last.as_ref().is_some_and(|last| !last.needs.is_empty());
        if s.listing && !needed {
            root = root.child(task_list(s));
        }
        root = root.child(task_chip(s));
    }
    root.child(pill(s))
}

const ROW: f32 = 32.0;
const ROWS: usize = 5;

/// The newest threads, as many as fit. One that needs the owner always gets a row.
fn recent(s: &LocalDive) -> Vec<&Task> {
    let (waiting, rest): (Vec<_>, Vec<_>) = s.tasks.iter().rev().partition(|t| t.state == TaskState::Waiting);
    let mut rows: Vec<_> = waiting.into_iter().chain(rest).take(ROWS).collect();
    rows.sort_by_key(|row| s.tasks.iter().position(|t| t.session == row.session));
    rows
}

fn state_color(state: TaskState) -> Color {
    match state {
        TaskState::Running => rgb(0xdb2777),
        TaskState::Waiting => rgb(0xf59e0b),
        TaskState::Done => rgb(0xececef),
        TaskState::Failed => rgb(0xf87171),
    }
}

/// A 14 px mark: a turning arc, an exclamation mark, a check or a cross.
fn state_mark(state: TaskState) -> El {
    let color = state_color(state);
    let stroke = |d: &str| {
        canvas(Shape::new().stroke_svg(d, 2.6 * 14.0 / 24.0, LineCap::Round, color).view_box(24.0, 24.0)).size(14.0, 14.0)
    };
    match state {
        TaskState::Running => canvas(
            Shape::new()
                .stroke_svg("M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18", 1.5, LineCap::Round, Color::WHITE.alpha(0.16))
                .stroke_svg("M12 3a9 9 0 0 1 9 9", 1.5, LineCap::Round, color)
                .view_box(24.0, 24.0),
        )
        .size(14.0, 14.0)
        .looping(LoopSpec::rotation(1.2)),
        TaskState::Waiting => stroke("M12 5v9M12 19h.01"),
        TaskState::Done => stroke("M20 6 9 17l-5-5"),
        TaskState::Failed => stroke("M6 6 18 18M18 6 6 18"),
    }
    .key(format!("{state:?}"))
}

/// Sits beside the dot while Nako has threads on this call. Press it to list them.
fn task_chip(s: &LocalDive) -> El {
    let has = |state| s.tasks.iter().any(|t| t.state == state);
    let state = [TaskState::Waiting, TaskState::Running, TaskState::Failed]
        .into_iter()
        .find(|state| has(*state))
        .unwrap_or(TaskState::Done);
    let count = s.tasks.iter().filter(|t| t.state == state).count();
    let left = SIZE.0 / 2.0 + if s.open() { PILL } else { DOT } / 2.0 + 8.0;
    row()
        .key("tasks")
        .hit()
        .label("Nako's tasks")
        .absolute(left, 16.0)
        .h(26.0)
        .pl(6.0)
        .pr(9.0)
        .gap(5.0)
        .center_y()
        .radius(13.0)
        .fill(rgb(0x111114))
        .border(1.0, if state == TaskState::Waiting { state_color(state).alpha(0.7) } else { Color::WHITE.alpha(0.14) })
        .shadow(6.0, 20.0, Color::BLACK.alpha(0.4))
        .child(state_mark(state))
        .child(text(count.to_string()).font(TextStyle::new(12.0, 500.0)).color(rgb(0xececef)).nowrap())
        .on_press(|s: &mut LocalDive, tx: &mut Tx| {
            s.listing = !s.listing;
            tx.animated();
        })
        .transition(Transition::scale(0.8).combined(Transition::opacity()))
        .transition_motion(fade(0.25), fade(0.2))
}

static TYPING: AtomicBool = AtomicBool::new(false);
/// A longer command doesn't fit, so it is reviewed in the chat.
const DETAIL: usize = 280;
/// Ignores a click already on its way when the card appears.
const SETTLE: f64 = 0.5;

/// Drops down when a thread can't go on without the owner. It has its own window, because
/// one that takes typing also takes the keyboard on any click.
pub struct NeedCard {
    need: Option<SkydiveNeed>,
    task: String,
    more: usize,
    top: f32,
    since: f64,
    draft: TextEdit,
    kit: Kit,
}

impl Default for NeedCard {
    fn default() -> Self {
        Self { need: None, task: String::new(), more: 0, top: TOP, since: 0.0, draft: TextEdit::default(), kit: nako_kit(true) }
    }
}

impl NeedCard {
    fn follow(&mut self, need: SkydiveNeed, task: String, more: usize, tx: &mut Tx) -> bool {
        let new = self.need.as_ref() != Some(&need);
        if new {
            self.draft = TextEdit::default();
            self.since = tx.clock();
            tx.animated();
        }
        let changed = new || self.more != more || self.task != task;
        (self.need, self.task, self.more) = (Some(need), task, more);
        changed
    }

    /// The need, once the card has been up long enough to be read as one.
    fn settled(&self, tx: &Tx) -> Option<SkydiveNeed> {
        self.need.clone().filter(|_| tx.clock() - self.since >= SETTLE)
    }

    fn approve(&mut self, approve: bool, tx: &mut Tx) {
        if let Some(need) = self.settled(tx) {
            app(move |s, tx| s.answer_local_approval(need, approve, tx));
        }
    }

    fn reply(&mut self, tx: &mut Tx) {
        let text = self.draft.text.trim().to_owned();
        if text.is_empty() {
            return;
        }
        if let Some(need) = self.settled(tx) {
            self.draft = TextEdit::default();
            app(move |s, tx| s.reply_local_need(need, text, tx));
        }
    }

    fn open_chat(&mut self) {
        if let Some(need) = &self.need {
            open_thread(need.session.clone());
        }
    }
}

fn open_thread(session: String) {
    app(move |s, tx| {
        let _ = tx.open_url(&format!("{}/#/c/{session}", s.origin_str()));
    });
}

fn need_scene(s: &mut NeedCard, kind: SkydiveNeedKind, task: &str, text: &str, detail: Option<&str>) {
    let detail = detail.map(str::to_owned);
    s.need = Some(SkydiveNeed { session: "s".into(), kind, text: text.into(), request: detail.as_ref().map(|_| "r".into()), detail });
    s.task = task.into();
}

pub fn need_spec() -> OverlaySpec<NeedCard> {
    OverlaySpec::new("local-dive-need", (560.0, 460.0), need_card)
        .options(OverlayOptions {
            display: DisplayTarget::UnderPointer,
            follow_pointer: true,
            placement: Some(OverlayPlacement::Edge {
                edge: ScreenEdge::Top,
                margin: 0.0,
                align: Align::Center,
                inset: 0.0,
            }),
            input: OverlayInput::Regions,
            exclude_from_capture: true,
            keys: KeyPolicy::OnDemand,
            ..Default::default()
        })
        .srgb_blend(true)
        .scenes(&[
            ("approval", |s| need_scene(s, SkydiveNeedKind::Approval, "Clean up old invoice exports", "Run a terminal command", Some("rm -r ~/exports/invoices-2025"))),
            ("long", |s| need_scene(s, SkydiveNeedKind::Approval, "Clean up old invoice exports", "Run a terminal command", Some(&"rm -r ~/exports/invoices-2025 ".repeat(12)))),
            ("question", |s| need_scene(s, SkydiveNeedKind::Question, "Draft the reply to Alex", "Should I send it from your work or personal email?", None)),
            ("secret", |s| need_scene(s, SkydiveNeedKind::Secret, "Check the shipping dashboard", "Password for the shipping dashboard", None)),
        ])
}

fn need_card(s: &NeedCard, _: &mut Cx<NeedCard>) -> El {
    let root = el().w_full().h_full().on_window_focus(|_: &mut NeedCard, focused, _| TYPING.store(focused, Ordering::Relaxed));
    let Some(need) = &s.need else { return root };
    let (fg, muted, amber) = (rgb(0xececef), rgb(0x8e8e99), rgb(0xf59e0b));
    let small = TextStyle::new(12.0, 400.0);
    let button = |label: &'static str, main: bool| {
        row()
            .key(label)
            .hit()
            .label(label)
            .h(CONTROL)
            .px(LABEL)
            .center()
            .radius(CONTROL / 2.0)
            .fill(if main { rgb(0xdb2777) } else { Color::WHITE.alpha(0.08) })
            .hover_scale(1.03)
            .press_scale(0.96)
            .child(text(label).font(TextStyle::new(13.0, 500.0)).color(if main { Color::WHITE } else { fg }).nowrap())
    };
    // The mark is drawn in the middle of its box, so pull the box out to line its stroke up with the text.
    let mark = el().size(3.0, 14.0).child(el().absolute(-5.5, 0.0).child(state_mark(TaskState::Waiting)));
    let mut head = row().w_full().px(LABEL).center_y().gap(8.0).child(mark).child(
        text(s.task.clone()).font(small).color(muted).truncate().grow(1.0).min_w(0.0),
    );
    if s.more > 0 {
        head = head.child(text(format!("{} more", s.more)).font(small).color(amber).nowrap());
    }
    let mut card = col()
        .key("need")
        .hit()
        .w(396.0)
        .padding(EDGE)
        .pt(EDGE + 4.0)
        .gap(10.0)
        .radius(CONTROL / 2.0 + EDGE)
        .fill(rgb(0x111114))
        .border(1.0, amber.alpha(0.55))
        .shadow(12.0, 36.0, Color::BLACK.alpha(0.45))
        .child(head)
        .child(el().w_full().px(LABEL).child(text(short(&need.text, 160)).font(TextStyle::new(14.0, 500.0)).color(fg).w_full().wrap()));
    let detail = need.detail.as_deref().unwrap_or_default();
    if !detail.is_empty() {
        card = card.child(el().w_full().px(LABEL).py(10.0).radius(CONTROL / 2.0).fill(Color::WHITE.alpha(0.06)).child(
            text(short(detail, DETAIL)).font(small).color(rgb(0xc9c9d1)).w_full().wrap_anywhere(),
        ));
    }
    let mut actions = row().w_full().center_y().gap(8.0);
    actions = match need.kind {
        SkydiveNeedKind::Approval if detail.chars().count() <= DETAIL => actions
            .child(button("Approve once", true).on_press(|s: &mut NeedCard, tx: &mut Tx| s.approve(true, tx)))
            .child(button("Deny", false).on_press(|s: &mut NeedCard, tx: &mut Tx| s.approve(false, tx))),
        SkydiveNeedKind::Approval => actions
            .child(button("Review in chat", true).on_press(NeedCard::open_chat))
            .child(button("Deny", false).on_press(|s: &mut NeedCard, tx: &mut Tx| s.approve(false, tx))),
        SkydiveNeedKind::Question => actions
            .child(
                row().h(CONTROL).grow(1.0).min_w(0.0).center_y().radius(CONTROL / 2.0).fill(Color::WHITE.alpha(0.08)).child(
                    TextInput::new(&s.draft)
                        .plain()
                        .width(None)
                        .height(30.0)
                        .label("Your answer")
                        .placeholder("Your answer")
                        .on_edit(|s: &mut NeedCard| &mut s.draft)
                        .on_submit(NeedCard::reply)
                        .build(&s.kit)
                        .grow(1.0)
                        .min_w(0.0),
                ),
            )
            .child(button("Send", true).on_press(NeedCard::reply)),
        SkydiveNeedKind::Secret => actions.child(button("Enter it in chat", true).on_press(NeedCard::open_chat)),
    };
    if need.kind == SkydiveNeedKind::Approval && detail.chars().count() <= DETAIL || need.kind == SkydiveNeedKind::Question {
        if need.kind == SkydiveNeedKind::Approval {
            actions = actions.child(el().grow(1.0));
        }
        actions = actions.child(
            row().key("open").hit().label("Open chat").h(CONTROL).pr(LABEL).center_y()
                .child(text("Open chat").font(small).color(muted).nowrap())
                .on_press(NeedCard::open_chat),
        );
    }
    root.child(row().key("need-row").absolute(0.0, s.top).w_full().justify_center().child(card.child(actions)))
}

fn short(line: &str, limit: usize) -> String {
    if line.chars().count() <= limit {
        return line.to_owned();
    }
    line.chars().take(limit).chain(['…']).collect()
}

fn task_list(s: &LocalDive) -> El {
    let note = |state| match state {
        TaskState::Waiting => "Needs you",
        TaskState::Failed => "Stopped",
        TaskState::Done => "Done",
        TaskState::Running => "",
    };
    let top = TOP + card_size(s).map_or(0.0, |(_, h)| h + 8.0);
    const GAP: f32 = 6.0;
    let height = recent(s).len() as f32 * ROW + 2.0 * GAP;
    let list = el()
        .key("task-list")
        .w(340.0)
        .h(height)
        .radius(ROW / 2.0 + GAP)
        .fill(rgb(0x111114))
        .border(1.0, Color::WHITE.alpha(0.14))
        .shadow(12.0, 36.0, Color::BLACK.alpha(0.45))
        .children(recent(s).iter().enumerate().map(|(i, task)| {
            let quiet = matches!(task.state, TaskState::Done | TaskState::Failed);
            row()
                .key(task.session.clone())
                .hit()
                .label(format!("Open {}", task.label))
                .absolute(GAP, GAP + i as f32 * ROW)
                .size(340.0 - 2.0 * GAP, ROW)
                .px(10.0)
                .gap(10.0)
                .center_y()
                .radius(ROW / 2.0)
                .hover_fill(Color::WHITE.alpha(0.06))
                .on_press({
                    let session = task.session.clone();
                    move |_: &mut LocalDive| open_thread(session.clone())
                })
                .child(state_mark(task.state))
                .child(
                    text(task.label.clone())
                        .font(body())
                        .color(if quiet { rgb(0x8e8e99) } else { rgb(0xececef) })
                        .truncate()
                        .grow(1.0)
                        .min_w(0.0),
                )
                .child(
                    text(note(task.state))
                        .font(TextStyle::new(12.0, 400.0))
                        .color(if quiet { rgb(0x8e8e99) } else { state_color(task.state) })
                        .nowrap(),
                )
        }))
        .transition(Transition::offset(0.0, -6.0).combined(Transition::opacity()))
        .transition_motion(fade(0.25), fade(0.2));
    row().key("task-list-row").absolute(0.0, top).w(SIZE.0).justify_center().child(list)
}

const SHIELD: &str = "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z";

/// The icon that stands in for the mic: its key, outline, inner mark and color.
fn sign(s: &LocalDive) -> Option<(&'static str, &'static str, &'static str, Color)> {
    let amber = rgb(0xf59e0b);
    Some(match s.phase {
        Phase::Checking => ("sign-checking", SHIELD, "M12 8v4M12 16h.01", amber),
        Phase::Unheard => (
            "sign-unheard",
            "M6 8.5a6.5 6.5 0 1 1 13 0c0 6-6 6-6 10a3.5 3.5 0 1 1-7 0",
            "M15 8.5a2.5 2.5 0 0 0-5 0v1a2 2 0 1 1 0 4",
            amber,
        ),
        Phase::Skipped => ("sign-skipped", "M5 4 15 12 5 20z", "M19 5v14", amber),
        Phase::Unanswered => ("sign-unanswered", "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z", "M14.5 7.5 9.5 12.5M9.5 7.5 14.5 12.5", rgb(0xf87171)),
        Phase::Blocked => ("sign-blocked", SHIELD, "M14.5 9.5 9.5 14.5M9.5 9.5 14.5 14.5", rgb(0xf87171)),
        _ => return None,
    })
}

static FACE: std::sync::LazyLock<rune::Image> = std::sync::LazyLock::new(|| {
    let face = rune::ImageCache::new(Arc::new(|| {})).load(Arc::<[u8]>::from(nako_client_state::NAKO_AVATAR_PNG));
    let _ = face.wait();
    face
});

/// The small mark on Nako's rim, centered on the diagonal. A muted mic wins, so the owner can always tell.
fn badge(s: &LocalDive) -> Option<El> {
    let mark = |key: &'static str, outline: &str, inner: &str, fill: Color, ink: Color| {
        let w = 2.6 * 12.0 / 24.0;
        row()
            .key(key)
            .absolute(SIZE.0 / 2.0 + 4.0, 24.0)
            .size(20.0, 20.0)
            .center()
            .radius(10.0)
            .fill(fill)
            .border(1.5, rgb(0x111114))
            .child(
                canvas(
                    Shape::new()
                        .stroke_svg(outline, w, LineCap::Round, ink)
                        .stroke_svg(inner, w, LineCap::Round, ink)
                        .view_box(24.0, 24.0),
                )
                .size(12.0, 12.0),
            )
            .transition(Transition::scale(0.6).combined(Transition::opacity()))
            .transition_motion(fade(0.2), fade(0.15))
    };
    if s.muted {
        let mic = "M12 19v3M19 10v2a7 7 0 0 1-14 0v-2M12 2a3 3 0 0 1 3 3v7a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3z";
        return Some(mark("badge-muted", mic, "M3 3 21 21", rgb(0xececef), rgb(0x111114)));
    }
    if s.phase == Phase::Done {
        return Some(mark("badge-done", "M20 6 9 17l-5-5", "", rgb(0xdb2777), Color::WHITE));
    }
    sign(s).map(|(key, outline, inner, color)| mark(key, outline, inner, color, rgb(0x111114)))
}

fn pill(s: &LocalDive) -> El {
    let open = s.open();

    let shell = el()
        .key("pill")
        .hit()
        .label(if s.muted { "Unmute" } else { "Mute" })
        .h(DOT)
        .radius(DOT / 2.0)
        .fill(rgb(0x111114))
        .border(1.0, Color::WHITE.alpha(0.14))
        .shadow(6.0, 20.0, Color::BLACK.alpha(0.4))
        .animated_width(
            if open { PILL } else { DOT },
            if open {
                Curve::from(Spring::from_omega_zeta(19.3, 0.75))
            } else {
                Curve::ease_in_out(0.38)
            },
        )
        .hover_scale(1.06)
        .press_scale(0.9)
        .on_press(|s: &mut LocalDive, tx: &mut Tx| {
            if s.last.as_ref().is_some_and(|last| last.starting || last.ended.is_some()) {
                return;
            }
            s.set_muted(!s.muted, tx);
            app(AppState::mute_local_dive);
        });

    let mut face = el().key("face").absolute(0.0, 0.0).w_full().h_full().clip_rounded(DOT / 2.0);
    // Everything is laid out from the middle, so the pill opens evenly around Nako.
    let middle = |key: &'static str, child: El| {
        row().key(key).absolute(0.0, 0.0).w_full().h_full().center().child(child)
    };
    // An empty anchor keeps the wave centered while the pill is narrower than it. It stays
    // mounted and only fades, because a leaving element would hold its old place as the pill closes.
    let wave = el().size(0.0, 0.0).child(canvas_live(&s.wave).absolute(-WAVE / 2.0, -11.5).size(WAVE, 23.0));
    face = face.child(
        middle("wave", wave)
            .opacity(if open { 1.0 } else { 0.0 })
            .opacity_motion(fade(if open { 0.1 } else { 0.26 })),
    );
    face = face.child(middle(
        "nako",
        el().size(32.0, 32.0)
            .shrink()
            .radius(16.0)
            .clip_rounded(16.0)
            .pixels_fit(FACE.pixels(), SurfaceFit::Fit)
            .opacity(if s.muted { 0.45 } else { 1.0 })
            .opacity_motion(Curve::ease_in_out(0.25)),
    ));

    let mut holder = row()
        .absolute(0.0, 9.0)
        .size(SIZE.0, DOT)
        .center()
        .key("pill-row")
        .child(shell.child(face));
    if let Some(trim) = &s.ring {
        let asking = matches!(s.phase, Phase::Asking | Phase::Checking | Phase::Skipped | Phase::Unheard);
        let blocked = matches!(s.phase, Phase::Blocked | Phase::Unanswered);
        let mut ring = el()
            .key("ring")
            .absolute(SIZE.0 / 2.0 - 20.0, 0.0)
            .size(40.0, 40.0)
            .child(arc("ring-work", rgb(0xdb2777), trim, !asking && !blocked))
            .child(arc("ring-ask", rgb(0xf59e0b), trim, asking))
            .child(arc("ring-blocked", rgb(0xf87171), trim, blocked))
            .transition(Transition::opacity())
            .transition_motion(fade(0.3).delay(0.3), fade(if s.phase == Phase::Done { 0.35 } else { 0.08 }));
        if matches!(s.phase, Phase::Working | Phase::Checking) {
            ring = ring.looping(LoopSpec::rotation(1.2));
        }
        holder = holder.child(ring);
    }
    if let Some(badge) = badge(s).filter(|_| !open) {
        holder = holder.child(badge);
    }
    holder
}

fn arc(key: &'static str, color: Color, trim: &Live<[f32; 2]>, on: bool) -> El {
    let points: Vec<[f32; 2]> = (0..=96)
        .map(|i| {
            let a = i as f32 / 96.0 * std::f32::consts::TAU;
            [20.0 + 19.0 * a.cos(), 20.0 + 19.0 * a.sin()]
        })
        .collect();
    canvas(Shape::new().stroke_with(points, false, 2.0, LineCap::Round, color))
        .key(key)
        .absolute(0.0, 0.0)
        .size(40.0, 40.0)
        .live_trim(trim.smooth_with(Curve::ease_in_out(0.45)))
        .opacity(if on { 1.0 } else { 0.0 })
        .opacity_motion(Curve::ease_in_out(0.4))
}

/// One line of words around `middle`.
fn words(key: &str, line: &str, middle: f32, color: Color) -> El {
    row()
        .key(key.to_owned())
        .absolute(INSET, middle - 18.0)
        .h(36.0)
        .center_y()
        .gap(WORD_GAP)
        .children(line.split_whitespace().enumerate().map(|(i, word)| {
            text(word.to_owned())
                .key(format!("{key}-{i}"))
                .font(body())
                .color(color)
                .nowrap()
                .transition(Transition::offset(0.0, 4.0).combined(Transition::opacity()))
                .transition_motion(fade(0.18).delay(0.08), fade(0.12))
        }))
        .transition(Transition::opacity())
        .transition_motion(fade(0.16).delay(0.09), fade(0.12))
}

/// The card's size. One line makes a pill.
fn card_size(s: &LocalDive) -> Option<(f32, f32)> {
    let asked = || words_width(&s.question[0]).max(words_width(&s.question[1]));
    let both = || words_width(&s.request).max(width(&s.step));
    let plain = |w: f32| w + 2.0 * INSET;
    // The stop button keeps the same distance to the top and the side.
    let stop = |w: f32, h: f32| w + INSET + 10.0 + STOP + corner(h) - STOP / 2.0;
    let (one, two, three) = (36.0, 3.0 * LINE, 4.0 * LINE);
    Some(match s.phase {
        Phase::Listening => return None,
        Phase::Speaking if s.request.is_empty() => return None,
        Phase::Speaking => (plain(words_width(&s.request)), one),
        Phase::Unheard => (plain(words_width(&s.step)), one),
        Phase::Working | Phase::Checking | Phase::Skipped if s.request.is_empty() => (stop(words_width(&s.step), one), one),
        Phase::Blocked | Phase::Unanswered if s.step.is_empty() => (plain(words_width(&s.request)), one),
        Phase::Working | Phase::Checking | Phase::Skipped => (stop(both(), two), two),
        Phase::Blocked | Phase::Unanswered => (plain(both()), two),
        Phase::Asking => (stop(asked(), two), two),
        Phase::Answering => (stop(asked(), three), three),
        Phase::Done => (plain(words_width(&s.result)), one),
    })
}

/// The corner radius of a card, which is also how far its first line sits from the top.
fn corner(h: f32) -> f32 {
    LINE.min(h / 2.0)
}

fn card(s: &LocalDive) -> Option<El> {
    let (fg, muted) = (rgb(0xececef), rgb(0x8e8e99));
    let (w, h) = card_size(s)?;
    let card = el()
        .key("card")
        .radius(corner(h))
        .fill(rgb(0x111114))
        .border(1.0, Color::WHITE.alpha(0.14))
        .shadow(12.0, 36.0, Color::BLACK.alpha(0.45))
        .origin(0.5, 0.0)
        .animated_width(
            w,
            if s.phase == Phase::Speaking { fade(0.24) } else { Curve::ease_in_out(0.35) },
        )
        .animated_height(h, Curve::ease_in_out(0.35))
        .transition(
            Transition::offset(0.0, -6.0)
                .combined(Transition::scale(0.97))
                .combined(Transition::opacity()),
        )
        .transition_motion(fade(0.25), Curve::ease_in_out(0.35));
    let mut face = el().key("face").absolute(0.0, 0.0).w_full().h_full().clip_rounded(corner(h));
    face = match s.phase {
        Phase::Speaking => face.child(words("request", &s.request, corner(h), fg)),
        Phase::Unheard => face.child(words("notice", &s.step, corner(h), fg)),
        Phase::Working | Phase::Checking | Phase::Skipped if s.request.is_empty() => face.child(words("notice", &s.step, corner(h), fg)),
        Phase::Blocked | Phase::Unanswered if s.step.is_empty() => face.child(words("request", &s.request, corner(h), fg)),
        Phase::Working | Phase::Checking | Phase::Skipped | Phase::Blocked | Phase::Unanswered => face.child(
            words("request", &s.request, corner(h), if matches!(s.phase, Phase::Blocked | Phase::Unanswered) { fg } else { muted })
                .transition_motion(fade(0.14).delay(0.2), fade(0.12)),
        ).child(
            el().key("steps")
                .absolute(0.0, 2.0 * LINE - 13.0)
                .size(w, 26.0)
                .clip_soft(0.0)
                .child(
                    row()
                        .key(s.step.clone())
                        .absolute(INSET, 0.0)
                        .h(26.0)
                        .center_y()
                        .child(text(s.step.clone()).font(body()).color(if matches!(s.phase, Phase::Blocked | Phase::Unanswered) { muted } else { fg }).nowrap())
                        .transition(Transition::roll(rune::Edge::Bottom).combined(Transition::opacity()))
                        .transition_motion(Curve::ease_in_out(0.36), Curve::ease_in_out(0.36)),
                )
                .transition(Transition::opacity())
                .transition_motion(fade(0.16).delay(0.3), fade(0.12)),
        ),
        Phase::Asking | Phase::Answering => {
            let color = if s.phase == Phase::Asking { fg } else { muted };
            let face = face
                .child(words("question-0", &s.question[0], LINE, color))
                .child(words("question-1", &s.question[1], 2.0 * LINE, color));
            if s.phase == Phase::Answering {
                face.child(words("answer", &s.answer, 3.0 * LINE, fg))
            } else {
                face
            }
        }
        Phase::Done => face.child(words("result", &s.result, corner(h), fg)),
        Phase::Listening => face,
    };
    if matches!(
        s.phase,
        Phase::Working | Phase::Checking | Phase::Skipped | Phase::Asking | Phase::Answering
    ) {
        face = face.child(
            row()
                .key("stop")
                .hit()
                .label("Stop")
                .absolute(w - corner(h) - STOP / 2.0, corner(h) - STOP / 2.0)
                .size(STOP, STOP)
                .center()
                .radius(STOP / 2.0)
                .fill(Color::WHITE.alpha(0.06))
                .child(el().size(8.0, 8.0).radius(1.5).fill(fg))
                .on_press(|_: &mut LocalDive| app(|s, _| s.stop_local_dive()))
                .transition(Transition::opacity())
                .transition_motion(fade(0.25).delay(0.4), fade(0.15)),
        );
    }
    Some(row().key("card-row").absolute(0.0, TOP).w(SIZE.0).justify_center().child(card.child(face)))
}
