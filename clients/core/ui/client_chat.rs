//! The chat panel beside a module's program: a small window of this app, with its transcript and composer.

use super::{chat, composer::composer};
use crate::state::AppState;
use crate::state::client_modules::{PANEL, Panel};
use nako_client_model::{HistoryMessage, Live};
use nako_client_ui_common::{icons, skeleton};
use rune::{
    AppHandle, Cx, DisplayTarget, El, Key, KeyEvent, OverlayPlacement, ScrollSpec, SharedWindowSpec, Tx, WindowHandle,
    WindowOptions, col, el, row, text,
};
use rune_kit::{IconButton, IconButtonVariant, Kit, KitCx, scroll_bar};
use std::cell::OnceCell;

const SIZE: (f32, f32) = (380.0, 460.0);
/// Room around the panel for its shadow.
const EDGE: f32 = 20.0;
/// The same corners as the app's dialogs.
const RADIUS: f32 = 20.0;
const WINDOW: (f32, f32) = (SIZE.0 + 2.0 * EDGE, SIZE.1 + 2.0 * EDGE);
/// The program's picture in points, and how far the figure reaches from its middle.
const PICTURE: f32 = 560.0;
const REACH: f32 = 110.0;
const GAP: f32 = 8.0;
const SCROLL: &str = "module-chat-scroll";

/// Opens the window the first time it is needed, and moves, shows and hides it after that.
pub fn panel(app: AppHandle<AppState>) -> Panel {
    let window: OnceCell<WindowHandle> = OnceCell::new();
    Box::new(move |at| {
        let Some(at) = at else {
            if let Some(window) = window.get() {
                window.hide();
            }
            return;
        };
        let (x, y) = beside(at);
        let window = window.get_or_init(|| app.open_shared_window(spec()));
        window.place(DisplayTarget::Primary, OverlayPlacement::Rect { x, y, width: WINDOW.0, height: WINDOW.1 });
        window.open();
        window.focus();
    })
}

fn spec() -> SharedWindowSpec<AppState> {
    SharedWindowSpec::new(PANEL, "Nako", WINDOW, view)
        .options(
            WindowOptions::default()
                .transparent(true)
                .borderless(true)
                .always_on_top(true)
                .resizable(false)
                .min_size((0.0, 0.0))
                .windows(|w| w.tool_window(true).undecorated_shadow(false))
                .linux(|l| l.skip_taskbar(true)),
        )
        .keep_running()
        .on_focus(|s, focused, tx| {
            s.client_chat_focus(focused);
            if focused {
                tx.focus_when_shown("module-chat-input", false);
            }
        })
        .on_key_capture(|s, event: &KeyEvent, _| {
            let escape = event.key == Key::Escape;
            if escape {
                s.hide_client_chat();
            }
            escape
        })
        .on_close(|s, _| s.hide_client_chat())
}

/// The window's corner: on the side of the figure with more room, its bottom near her knees, inside her screen.
/// It depends only on where she is, so the panel opens in the same spot every time.
fn beside(at: Option<(i32, i32)>) -> (f32, f32) {
    let displays = rune::displays();
    let Some(main) = displays.iter().find(|d| d.primary).or(displays.first()) else { return (0.0, 0.0) };
    let scale = main.scale as f32;
    let area = |d: &rune::Display| {
        let ((x, y), (w, h)) = d.work_area();
        (x as f32 / scale, y as f32 / scale, w as f32 / scale, h as f32 / scale)
    };
    let corner = at.map(|(x, y)| (x as f32, y as f32));
    let holds = |&(x, y, w, h): &(f32, f32, f32, f32)| {
        corner.is_some_and(|(left, top)| {
            let (mx, my) = (left + PICTURE / 2.0, top + PICTURE / 2.0);
            mx >= x && mx < x + w && my >= y && my < y + h
        })
    };
    let (x, y, w, h) = displays.iter().map(area).find(holds).unwrap_or_else(|| area(main));
    let (left, top) = corner.unwrap_or((x + w - PICTURE, y + h - PICTURE));
    let middle = left + PICTURE / 2.0;
    let side = if middle > x + w / 2.0 { middle - REACH - GAP - SIZE.0 } else { middle + REACH + GAP };
    let bottom = top + PICTURE * 0.86;
    (
        side.min(x + w - SIZE.0 - GAP).max(x + GAP) - EDGE,
        (bottom - SIZE.1).min(y + h - SIZE.1 - GAP).max(y + GAP) - EDGE,
    )
}

fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    cx.with_kit(&s.kit_theme, |cx| {
        let k = cx.kit();
        let still = cx.is_reduced_motion() || cx.system_reduced_motion();
        let card = col()
            .key("module-chat")
            .size(SIZE.0, SIZE.1)
            .radius(RADIUS)
            .clip_rounded(RADIUS)
            .fill(k.c.bg_base)
            .border(1.0, k.c.border_strong)
            .children(s.client.open.as_deref().map(|name| content(s, name, still, &k)));
        let shadow = k.elevate(el().size(SIZE.0, SIZE.1).radius(RADIUS), &k.elevation.overlay).absolute(EDGE, EDGE);
        let root = el().w_full().h_full().child(shadow).child(el().absolute(EDGE, EDGE).child(card));
        rune_kit::root(root, Vec::new())
    })
}

fn content(s: &AppState, name: &str, still: bool, k: &Kit) -> El {
    let session = s.client_session();
    let mut head = row()
        .w_full()
        .h(44.0)
        .pl(18.0)
        .pr(10.0)
        .center_y()
        .child(text(s.module_title(name)).font(k.ty.ui_medium).color(k.c.text_base).grow(1.0).truncate());
    if let Some(id) = session.clone() {
        head = head.child(
            IconButton::new(&icons::ARROW_UP_RIGHT)
                .variant(IconButtonVariant::Ghost)
                .label("Open full chat")
                .on_press(move |s: &mut AppState| s.open_in_app(format!("{}/#/c/{id}", s.origin_str())))
                .build(k),
        );
    }
    let chat = session.as_ref().and_then(|id| s.mini_threads.get(id));
    let unsent = s.client.unsent.get(name);
    let mut body = col().w_full();
    if session.is_some() && !chat.is_some_and(|chat| chat.loaded) {
        body = body.px(14.0).py(12.0).child(skeleton::turn_skeletons(2, k));
    } else {
        let mut messages: Vec<HistoryMessage> = chat.map(|chat| chat.messages.clone()).unwrap_or_default();
        messages.extend(unsent.into_iter().flat_map(|unsent| unsent.said.iter().cloned()));
        let requests = chat.map(|chat| &chat.requests[..]).unwrap_or_default();
        let sending = unsent.is_some_and(|unsent| unsent.error.is_none() && !unsent.said.is_empty());
        let working = (sending || chat.is_some_and(|chat| chat.running)) && requests.is_empty();
        let idle = Live::default();
        let live = chat.and_then(|chat| chat.live.as_ref()).unwrap_or(&idle);
        let id = session.as_deref().unwrap_or_default();
        body = body.child(chat::mini_messages(s, id, &messages, working.then_some(live), working, still, k));
        for request in requests {
            let card = if request.is_secret() {
                text("Open the full chat to enter the secret.").font(k.ty.ui).color(k.c.text_base).wrap()
            } else {
                chat::render_request(s, request, k)
            };
            body = body.child(el().w_full().px(14.0).pb(10.0).child(card));
        }
    }
    let error = unsent.and_then(|unsent| unsent.error.as_ref()).or_else(|| chat.and_then(|chat| chat.error.as_ref()));
    if let Some(error) = error {
        body = body.child(el().w_full().px(14.0).pb(10.0).child(nako_client_ui_common::settings_ui::inline_error(error, k)));
    }
    let viewport = col().key(SCROLL).grow(1.0).min_h(0.0).w_full().scroll(ScrollSpec::stick_bottom()).child(body);
    let send = |s: &mut AppState, tx: &mut Tx| {
        s.send_client_chat();
        tx.scroll_to_bottom_instant(SCROLL);
    };
    col()
        .w_full()
        .h_full()
        .child(head)
        .child(scroll_bar(k, "module-chat-area", SCROLL, viewport).grow(1.0).min_h(0.0).w_full())
        .child(
            el().w_full()
                .px(10.0)
                .pb(10.0)
                .child(composer::small(k, "module-chat", &s.client.draft, "Tell me anything", |s| &mut s.client.draft, send)),
        )
}
