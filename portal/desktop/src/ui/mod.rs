pub(crate) mod attachment_preview;
mod chat;
pub(crate) mod chat_files;
mod composer;
mod connect;
mod dialogs;
mod docs;
mod group_dock;
pub(crate) mod lightbox;
pub(crate) mod modal;
mod preset_picker;
mod settings;
mod sidebar;
mod skeleton;
mod slide_confirm;

use crate::icons;
use crate::model::{AppUpdateState, short_build_label};
use crate::state::{ActiveModal, ActivePopover, ActiveRoute, AppState, Screen, SettingsPage};
use rune::{Anim, Cx, Drag, El, Key, KeyEvent, Live, Phase, SurfaceFit, Tx, col, el, icon, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, KitCx, WindowTitlebar};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

/// Viewport width breakpoint of the mobile drawer layout.
pub const PHONE_BREAKPOINT: f32 = 768.0;

/// Drawer flick tuning, in logical pt and seconds.
const DRAWER_FLICK_SPEED: f32 = 150.0;
const DRAWER_FLICK_WINDOW_SECS: f64 = 0.15;
const DRAWER_FLICK_DISTANCE: f32 = 24.0;
const DRAWER_STALE_FLICK_SECS: f64 = 0.1;
const DRAWER_COMMIT: f32 = 1.0 / 3.0;
/// Touches handled in one frame share its clock, so a swipe is never timed as shorter than this.
const DRAWER_MIN_FLICK_SECS: f32 = 1.0 / 60.0;

#[derive(Clone, Copy, Default)]
struct DrawerDragState {
    start_open: bool,
    start_offset: f32,
    last_offset: f32,
    engaged: bool,
    ignored: bool,
}

struct LiveDrawer {
    panel_offset: Live<[f32; 2]>,
    scrim_opacity: Live<f32>,
    composer_rect: Cell<[f32; 4]>,
    drag_active: Cell<bool>,
    initialized: Cell<bool>,
    last_width: Cell<f32>,
    drag: Cell<DrawerDragState>,
    samples: RefCell<Vec<(f32, f64)>>,
}

impl LiveDrawer {
    fn new() -> Self {
        Self {
            panel_offset: Live::new([0.0, 0.0]),
            scrim_opacity: Live::new(0.0),
            composer_rect: Cell::new([0.0; 4]),
            drag_active: Cell::new(false),
            initialized: Cell::new(false),
            last_width: Cell::new(0.0),
            drag: Cell::new(DrawerDragState::default()),
            samples: RefCell::new(Vec::new()),
        }
    }

    fn set_rest(&self, open: bool, width: f32, snap: bool) {
        let x = if open { 0.0 } else { -width };
        let opacity = if open { 1.0 } else { 0.0 };
        if snap {
            self.panel_offset.snap([x, 0.0]);
            self.scrim_opacity.snap(opacity);
        } else {
            self.panel_offset.set([x, 0.0]);
            self.scrim_opacity.set(opacity);
        }
    }
}

thread_local! {
    static DRAWERS: RefCell<HashMap<u64, Rc<LiveDrawer>>> = RefCell::new(HashMap::new());
}

fn live_drawer() -> Rc<LiveDrawer> {
    let rt_id = rune::current_runtime_id();
    DRAWERS.with(|map| {
        let mut map = map.borrow_mut();
        if map.len() >= 16 && !map.contains_key(&rt_id) {
            map.retain(|_, v| Rc::strong_count(v) > 1 || v.drag_active.get());
        }
        Rc::clone(map.entry(rt_id).or_insert_with(|| Rc::new(LiveDrawer::new())))
    })
}

pub(super) fn composer_rect_writer() -> impl Fn([f32; 4]) + 'static {
    let slot = live_drawer();
    move |rect| slot.composer_rect.set(rect)
}

pub(super) fn clear_composer_rect() {
    live_drawer().composer_rect.set([0.0; 4]);
}

pub fn is_phone(cx: &Cx<AppState>) -> bool {
    cx.window_size().0 < PHONE_BREAKPOINT
}

pub fn mobile_drawer_width(viewport_w: f32) -> f32 {
    (viewport_w * 0.85).clamp(240.0, 384.0).min(viewport_w.max(1.0))
}

/// Velocity in pt/s over the last `DRAWER_FLICK_WINDOW_SECS` of `(offset, at)` samples. A change
/// of direction that then travels `DRAWER_FLICK_DISTANCE` is the flick, so only it is measured; a
/// shorter one is the finger recoiling as it lifts and counts as part of the swipe before it.
fn drawer_flick_speed(samples: &[(f32, f64)], end_at: f64) -> f32 {
    let Some(&(last_offset, last_at)) = samples.last() else {
        return 0.0;
    };
    if samples.len() < 2 || end_at - last_at > DRAWER_STALE_FLICK_SECS {
        return 0.0;
    }
    let mut window_start = samples.len() - 1;
    let mut turn = None;
    let mut dir = 0.0;
    for i in (0..samples.len() - 1).rev() {
        if last_at - samples[i].1 > DRAWER_FLICK_WINDOW_SECS {
            break;
        }
        let step = samples[i + 1].0 - samples[i].0;
        if turn.is_none() && step.abs() > 2.0 {
            if dir != 0.0 && step.signum() != dir {
                turn = Some(i + 1);
            }
            dir = step.signum();
        }
        window_start = i;
    }
    let first = turn
        .filter(|&at| (last_offset - samples[at].0).abs() >= DRAWER_FLICK_DISTANCE)
        .unwrap_or(window_start);
    let dt = ((last_at - samples[first].1) as f32).max(DRAWER_MIN_FLICK_SECS);
    (last_offset - samples[first].0) / dt
}

fn rect_contains(r: [f32; 4], x: f32, y: f32) -> bool {
    r[2] > 0.0 && r[3] > 0.0 && x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3]
}

pub fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    cx.with_kit(&s.kit_theme, |cx| {
        let k = cx.kit();
        let mut layer = Vec::new();

        let updating_note = if let AppUpdateState::Installing { ref version } = s.app_update {
            let label = short_build_label(version);
            Some(format!("Installing {label}. Nako restarts when it's done."))
        } else if let Some(ref running) = s.running_server_update {
            let label = running
                .to
                .as_deref()
                .map(short_build_label)
                .unwrap_or_else(|| "the update".to_owned());
            Some(format!(
                "Installing {label}. Nako comes back when it's done."
            ))
        } else {
            None
        };

        let body = if let Some(ref note) = updating_note {
            updating_screen(note, &k, cx)
        } else {
            match s.screen {
                Screen::Connect => connect::connect_screen(s, &k, cx),
                Screen::SignIn => connect::signin_screen(s, &k, cx),
                Screen::Main => main_shell(s, &k, cx, &mut layer),
                Screen::ApproveDesktop => connect::approve_desktop_screen(s, &k, cx),
            }
        };

        if updating_note.is_none() {
            dialogs::build_dialogs(s, &k, cx, &mut layer);
        }

        let root = col()
            .key("nako-root")
            .w_full()
            .h_full()
            .fill(k.c.bg_base)
            .on_key_preview(handle_global_keys)
            .child(body);

        rune_kit::root(root, layer).on_paste_content(|s: &mut AppState, content, _| {
            if s.can_paste_attachment() {
                s.handle_clipboard_paste(content);
            }
        })
    })
}

pub fn handle_global_keys(s: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let cmd_char = match &ev.key {
        Key::Command(c) => Some(c.to_ascii_lowercase()),
        Key::Text(ch) if ev.mods.primary() => ch.chars().next().map(|c| c.to_ascii_lowercase()),
        _ => None,
    };
    if let Some(ch) = cmd_char {
        match ch {
            'k' if s.screen == Screen::Main => {
                if matches!(s.modal, ActiveModal::Search) {
                    s.close_modal();
                } else {
                    s.open_search();
                }
                return true;
            }
            'b' if s.screen == Screen::Main => {
                toggle_chats(s, tx);
                return true;
            }
            'n' if s.screen == Screen::Main => {
                s.open_new_chat(tx);
                return true;
            }
            'f' if s.screen == Screen::Main && matches!(s.route, ActiveRoute::Chat(_)) => {
                s.chat_find_open = !s.chat_find_open;
                s.chat_find_idx = 0;
                if s.chat_find_open {
                    tx.focus_when_shown("chat-find-input", true);
                }
                return true;
            }
            ',' if s.screen == Screen::Main => {
                s.open_settings(SettingsPage::General, tx);
                return true;
            }
            _ => {}
        }
    }
    if ev.key == Key::Escape {
        if s.dictation_is_capturing() {
            s.cancel_dictation();
            return true;
        }
        if matches!(s.modal, ActiveModal::ModuleSettings { .. })
            && let Some(open) = s.settings.module_form.pickers.values_mut().find(|p| p.is_open())
        {
            open.close();
            return true;
        }
        if !matches!(s.modal, ActiveModal::None) {
            s.close_modal();
            return true;
        }
        if s.chat_find_open {
            s.chat_find_open = false;
            return true;
        }
        if !matches!(s.popover, ActivePopover::None) {
            s.close_popovers();
            return true;
        }
        if s.chat_files.docked {
            s.set_files_docked(false, tx);
            return true;
        }
        if s.step_back_group_dock(tx) {
            return true;
        }
        if s.mobile_drawer_open {
            s.close_mobile_drawer();
            return true;
        }
    }
    false
}

// Keep at least a small desktop's worth of space for the conversation and files together.
const BOTH_SIDEBARS_WIDTH: f32 = PHONE_BREAKPOINT + sidebar::SIDEBAR_WIDTH;

fn show_sidebar(s: &AppState, width: f32) -> bool {
    s.sidebar_open && (!s.files_open() || width >= BOTH_SIDEBARS_WIDTH)
}

fn toggle_chats(s: &mut AppState, tx: &mut Tx) {
    if !s.chat_files.docked {
        return s.toggle_sidebar(tx);
    }
    tx.read_layout("main-shell", |s: &mut AppState, rect, tx| {
        // On compact desktops the two side panels take turns, without changing preferences.
        if rect.is_some_and(|r| r[2] < BOTH_SIDEBARS_WIDTH) {
            s.set_files_docked(false, tx);
            if s.sidebar_open {
                return;
            }
        }
        s.toggle_sidebar(tx);
    });
}

fn main_shell(
    s: &AppState,
    k: &Kit,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let (vw, _) = cx.window_size();
    let phone = vw < PHONE_BREAKPOINT;
    let slot = live_drawer();

    if !matches!(s.route, ActiveRoute::NewChat | ActiveRoute::Chat(_)) {
        slot.composer_rect.set([0.0; 4]);
    }

    let right_pane = match s.route {
        ActiveRoute::Settings(page) => settings::view(s, page, k, cx, layer),
        ActiveRoute::Docs => docs::view(s, k, cx),
        ActiveRoute::NewChat | ActiveRoute::Chat(_) => {
            let main_col = col()
                .key("main-column")
                .grow(1.0)
                .min_w(0.0)
                .min_h(0.0)
                .h_full()
                .fill(k.c.bg_base)
                .child(chat::header(s, k, cx, layer));
            // A new chat on a wide screen puts the greeting and the composer together a little
            // above the middle; on a phone the composer stays at the
            // bottom, under the thumb.
            let main_col = if matches!(s.route, ActiveRoute::NewChat) && !phone {
                let (_, vh) = cx.window_size();
                main_col.child(chat::body(s, k, cx, layer)).child(
                    col()
                        .key("new-chat-center")
                        .grow(1.0)
                        .min_h(0.0)
                        .w_full()
                        .justify_center()
                        .pb(vh * 0.16)
                        .child(chat::empty_new_chat(s, k, false, phone))
                        .child(composer::view(s, k, cx, layer)),
                )
            } else {
                main_col
                    .child(chat::body(s, k, cx, layer))
                    .child(composer::view(s, k, cx, layer))
            };

            let mut content = row()
                .key("chat-pane")
                .grow(1.0)
                .min_w(0.0)
                .min_h(0.0)
                .w_full()
                .h_full()
                .on_drop_hover(|s: &mut AppState, hovering, _| {
                    s.drop_hover = hovering;
                })
                .on_drop_file_handles(|s: &mut AppState, handles, _| {
                    s.drop_hover = false;
                    s.add_attachment_handles(handles);
                })
                .child(main_col)
                .children((!phone && s.files_open()).then(|| chat_files::dock(s, k, cx)));

            if s.drop_hover {
                let overlay = col()
                    .key("drop-overlay")
                    .absolute(0.0, 0.0)
                    .w_full()
                    .h_full()
                    .center()
                    .padding(16.0)
                    .fill(k.c.bg_base.alpha(0.86))
                    .child(
                        col()
                            .w_full()
                            .h_full()
                            .center()
                            .gap(8.0)
                            .radius(14.0)
                            .border(1.5, k.c.bg_accent.alpha(0.6))
                            .child(icon(&icons::PAPERCLIP, 24.0).color(k.c.icon_accent))
                            .child(
                                text("Drop files to attach")
                                    .font(k.ty.body_medium)
                                    .color(k.c.text_base),
                            ),
                    );
                content = content.child(overlay);
            }
            content
        }
    };

    if !phone {
        slot.initialized.set(false);
        slot.drag_active.set(false);
        let mut split = row().key("main-shell").w_full().h_full().min_h(0.0);
        if show_sidebar(s, vw) {
            split = split.child(sidebar::view(s, k, cx, layer, false, sidebar::SIDEBAR_WIDTH));
        }
        return split.child(right_pane);
    }

    let drawer_w = mobile_drawer_width(vw);
    let reduced = cx.is_reduced_motion();
    let anim: Anim = if reduced {
        Anim::INSTANT
    } else {
        k.motion.disclosure.into()
    };

    if !slot.drag_active.get() {
        let width_changed_while_closed =
            (slot.last_width.get() - drawer_w).abs() > 0.5 && !s.mobile_drawer_open;
        let snap = reduced || !slot.initialized.get() || width_changed_while_closed;
        slot.set_rest(s.mobile_drawer_open, drawer_w, snap);
        slot.initialized.set(true);
        slot.last_width.set(drawer_w);
    }

    let page_layer = if s.mobile_drawer_open {
        right_pane.inert()
    } else {
        right_pane
    };

    let mut scrim = el()
        .key("mobile-drawer-scrim")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .fill(k.c.scrim)
        .live_opacity(slot.scrim_opacity.smooth_with(anim));
    scrim = if s.mobile_drawer_open {
        scrim
            .role("button")
            .label("Close chats")
            .on_press(|s: &mut AppState| s.close_mobile_drawer())
    } else {
        scrim.inert().a11y_hidden()
    };

    let mut drawer_panel = el()
        .key("mobile-drawer-panel")
        .on_mount(|s: &mut AppState, _| s.chat_files.docked = false)
        .pin(Some(0.0), Some(0.0), None, Some(0.0))
        .w(drawer_w)
        .h_full()
        .live_offset(slot.panel_offset.smooth_with(anim))
        .child(sidebar::view(s, k, cx, layer, true, drawer_w));
    drawer_panel = if s.mobile_drawer_open {
        k.elevate(drawer_panel, &k.elevation.overlay)
            .role("dialog")
            .label("Chats")
    } else {
        drawer_panel.inert().a11y_hidden()
    };

    let mut shell = el()
        .key("main-shell")
        .w_full()
        .h_full()
        .min_w(0.0)
        .min_h(0.0)
        .clip_soft(0.0)
        .child(page_layer)
        .child(scrim)
        .child(drawer_panel);

    if matches!(s.modal, ActiveModal::None) {
        let drag_slot = Rc::clone(&slot);
        shell = shell
            .touch_drag_axis(true)
            .claims_drag_axis(true)
            .drag_threshold(f32::INFINITY)
            .on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
                if !d.touch() {
                    tx.live_only();
                    return;
                }
                let now = tx.clock();
                match d.phase {
                    Phase::Down => {
                        let start_open = s.mobile_drawer_open;
                        let start_offset = if start_open { drawer_w } else { 0.0 };
                        let ignored = !start_open
                            && rect_contains(drag_slot.composer_rect.get(), d.start_x, d.start_y);
                        drag_slot.drag_active.set(!ignored);
                        drag_slot.drag.set(DrawerDragState {
                            start_open,
                            start_offset,
                            last_offset: start_offset,
                            engaged: false,
                            ignored,
                        });
                        let mut samples = drag_slot.samples.borrow_mut();
                        samples.clear();
                        samples.push((start_offset, now));
                        tx.live_only();
                    }
                    Phase::Move => {
                        let mut st = drag_slot.drag.get();
                        if st.ignored {
                            tx.live_only();
                            return;
                        }
                        if !st.engaged {
                            let toward = if st.start_open {
                                d.dx < 0.0
                            } else {
                                d.dx > 0.0
                            };
                            if !toward {
                                tx.live_only();
                                return;
                            }
                            st.engaged = true;
                        }
                        let offset = (st.start_offset + d.dx).clamp(0.0, drawer_w);
                        st.last_offset = offset;
                        let mut samples = drag_slot.samples.borrow_mut();
                        samples.push((offset, now));
                        let stale = samples
                            .iter()
                            .take_while(|sample| sample.1 < now - DRAWER_FLICK_WINDOW_SECS)
                            .count()
                            .min(samples.len().saturating_sub(2));
                        samples.drain(..stale);
                        drop(samples);
                        drag_slot.drag.set(st);
                        drag_slot.panel_offset.snap([offset - drawer_w, 0.0]);
                        drag_slot
                            .scrim_opacity
                            .snap((offset / drawer_w).clamp(0.0, 1.0));
                        tx.live_only();
                    }
                    Phase::Up => {
                        let st = drag_slot.drag.get();
                        drag_slot.drag_active.set(false);
                        if st.ignored || !st.engaged {
                            tx.live_only();
                            return;
                        }
                        if d.cancelled() {
                            drag_slot.set_rest(st.start_open, drawer_w, reduced);
                            tx.live_only();
                            return;
                        }
                        let speed = drawer_flick_speed(&drag_slot.samples.borrow(), now);
                        let moved = (st.last_offset - st.start_offset).abs();
                        let next_open = if moved >= DRAWER_FLICK_DISTANCE
                            && speed.abs() > DRAWER_FLICK_SPEED
                        {
                            speed > 0.0
                        } else if st.start_open {
                            st.last_offset > drawer_w * (1.0 - DRAWER_COMMIT)
                        } else {
                            st.last_offset > drawer_w * DRAWER_COMMIT
                        };
                        drag_slot.set_rest(next_open, drawer_w, reduced);
                        if next_open != s.mobile_drawer_open {
                            if next_open {
                                s.open_mobile_drawer();
                            } else {
                                s.close_mobile_drawer();
                            }
                        } else {
                            tx.live_only();
                        }
                    }
                }
            });
    }

    shell
}

pub fn avatar_el(s: &AppState, size: f32) -> El {
    el().size(size, size)
        .radius(size * 0.25)
        .clip_rounded(size * 0.25)
        .pixels_fit(s.avatar_image.pixels(), SurfaceFit::Fit)
}

/// Borderless page header,
/// built on `rune_kit::WindowTitlebar` on desktop and a safe-area-aware bar on mobile.
pub fn page_header(
    key: &'static str,
    title: impl Into<String>,
    s: &AppState,
    k: &Kit,
    cx: &Cx<AppState>,
    trailing: Vec<El>,
) -> El {
    page_header_with_back(key, title, s, k, cx, None::<fn(&mut AppState)>, trailing)
}

pub fn page_header_with_back(
    key: &'static str,
    title: impl Into<String>,
    s: &AppState,
    k: &Kit,
    cx: &Cx<AppState>,
    on_back: Option<impl Fn(&mut AppState) + 'static>,
    trailing: Vec<El>,
) -> El {
    let safe = cx.safe_area();
    if is_phone(cx) {
        let leading = if let Some(back) = on_back {
            IconButton::new(&icons::CHEVRON_LEFT)
                .variant(IconButtonVariant::Ghost)
                .label("Back")
                .on_press(back)
                .build(k)
                .key("mobile-back-btn")
        } else {
            IconButton::new(&icons::MENU)
                .variant(IconButtonVariant::Ghost)
                .label("Chats")
                .on_press(|s: &mut AppState| s.open_mobile_drawer())
                .build(k)
                .key("mobile-menu-btn")
        };

        let mut bar = row()
            .key(key)
            .w_full()
            .h(46.0 + safe[0])
            .pt(safe[0])
            .pl(8.0 + safe[3])
            .pr(8.0 + safe[1])
            .center_y()
            .gap(4.0)
            .fill(k.c.bg_base)
            .child(leading)
            .child(
                text(title.into())
                    .key("page-header-title")
                    .font(k.ty.body_medium)
                    .color(k.c.text_base)
                    .px(4.0)
                    .grow(1.0)
                    .min_w(0.0)
                    .truncate(),
            );

        for item in trailing {
            bar = bar.child(item);
        }
        return bar;
    }

    let mut insets = cx.chrome_insets();
    let sidebar_visible = show_sidebar(s, cx.window_size().0);
    if sidebar_visible {
        // The sidebar already reserves the leading macOS traffic-light inset.
        insets.leading = 0.0;
    }

    if s.files_open() {
        // The files panel owns the right edge of the window.
        insets.trailing = 0.0;
    }

    let mut bar = WindowTitlebar::from_insets(insets)
        .key(key)
        .height(insets.height.max(46.0))
        .leading_padding(12.0)
        .trailing_padding(10.0)
        .gap(4.0)
        .fill(k.c.bg_base);

    if !sidebar_visible {
        bar = bar.leading(
            IconButton::new(&icons::CHEVRON_RIGHT)
                .variant(IconButtonVariant::Ghost)
                .label("Show chats")
                .on_press_tx(toggle_chats)
                .build(k),
        );
    }

    bar = bar.tabs(
        text(title.into())
            .font(k.ty.body_medium)
            .color(k.c.text_base)
            .px(4.0)
            .truncate(),
    );

    for item in trailing {
        bar = bar.trailing(item);
    }

    if let Some(controls) = window_controls(k, !s.files_open() && needs_custom_window_controls()) {
        bar = bar.trailing(controls);
    }

    bar.build(k)
}

/// Thin 10px Windows/Linux caption buttons for frameless windows (hidden on macOS native chrome).
pub fn window_controls(k: &Kit, show_controls: bool) -> Option<El> {
    if !show_controls {
        return None;
    }
    let btn = |key: &'static str, glyph: &'static rune::Icon, label: &'static str, danger: bool| {
        let hover_fill = if danger {
            crate::theme::rgb(0xe81123)
        } else {
            k.c.hover
        };
        el().key(key)
            .role("button")
            .label(label)
            .focusable(true)
            .size(34.0, 28.0)
            .radius(6.0)
            .center()
            .hover_fill(hover_fill)
            .child(icon(glyph, 10.0).color(k.c.icon_muted))
    };

    Some(
        row()
            .key("window-controls")
            .center_y()
            .gap(2.0)
            .pl(4.0)
            .child(
                btn("win-min", &icons::WIN_MINIMIZE, "Minimize", false)
                    .on_press_tx(|_: &mut AppState, tx| tx.minimize()),
            )
            .child(
                btn("win-max", &icons::WIN_MAXIMIZE, "Maximize", false)
                    .on_press_tx(|_: &mut AppState, tx| tx.toggle_maximized()),
            )
            .child(
                btn("win-close", &icons::WIN_CLOSE, "Close", true)
                    .on_press_tx(|_: &mut AppState, tx| tx.close_window()),
            ),
    )
}

pub fn needs_custom_window_controls() -> bool {
    !cfg!(target_os = "macos") && !cfg!(target_arch = "wasm32") && !cfg!(target_os = "android")
}

fn updating_screen(note: &str, k: &Kit, cx: &Cx<AppState>) -> El {
    let reduced = cx.is_reduced_motion() || cx.system_reduced_motion();
    let insets = cx.chrome_insets();
    let mut top = WindowTitlebar::from_insets(insets)
        .key("updating-titlebar")
        .height(insets.height.max(40.0))
        .fill(k.c.bg_base);
    if let Some(ctrl) = window_controls(k, needs_custom_window_controls()) {
        top = top.trailing(ctrl);
    }
    col()
        .key("updating-screen")
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top.build(k))
        .child(
            col()
                .grow(1.0)
                .w_full()
                .center()
                .gap(10.0)
                .px(24.0)
                .child(
                    text("Updating")
                        .font(k.ty.body_medium)
                        .color(k.c.text_base),
                )
                .child(
                    text(note)
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                )
                .child(
                    el().pt(4.0).child(chat::working_shimmer(
                        "installing…",
                        k.c.bg_base,
                        reduced,
                        k,
                    )),
                ),
        )
}
