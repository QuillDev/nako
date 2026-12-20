mod sign_in;
mod skydive;

use super::{is_phone, sidebar};
use crate::backend::BackendCmd;
use crate::contracts::{DesktopInput as Input, DesktopReply, DesktopRequest as Request};
use crate::icons;
use crate::state::{ActiveModal, AppState};
use base64::Engine;
use nako_rune_ui::TextInput;
use rune::{
    Color, Cx, Drag, El, Icon, Image, Key, KeyEvent, Phase, Pixels, SurfaceFit, TextEdit, Tx, col, el, row,
    text,
};
use rune_kit::{Badge, BadgeVariant, IconButton, IconButtonVariant, Kit, Loader};
use skydive::Prompt;
use std::sync::Arc;

#[derive(Default)]
pub(crate) struct Viewer {
    id: Arc<()>,
    name: String,
    pub(crate) machine: Option<String>,
    login: sign_in::Login,
    ticket: Option<String>,
    hash: String,
    frame: Option<Pixels>,
    stream: Option<tokio::sync::oneshot::Sender<()>>,
    decoding: Option<Image>,
    next: f64,
    sending: bool,
    pending: Vec<Input>,
    error: Option<String>,
    maximized: bool,
    zoom: f32,
    pan: [f32; 2],
    keyboard: Option<TextEdit>,
    check_focus: bool,
    awaiting_focus: bool,
    skydive: skydive::Controls,
    local_dive: bool,
}

impl Viewer {
    fn command(&self, request: Request) -> BackendCmd {
        BackendCmd::ViewDesktop {
            name: self.name.clone(),
            machine: self.machine.clone(),
            id: self.id.clone(),
            request,
        }
    }

    fn primary_prompt(&self) -> Prompt {
        if self.machine.is_some() && !self.local_dive { Prompt::PrivateChat } else { Prompt::Dive }
    }

    fn push(&mut self, event: Input) {
        if self.login.visible() { return; }
        if self.machine.is_some() && self.skydive.open()
            && !matches!(event, Input::Motion { .. } | Input::Release)
        {
            self.skydive.stop();
        }
        // Collapse pointer travel, never a button transition or a keystroke.
        if matches!(event, Input::Motion { .. })
            && matches!(self.pending.last(), Some(Input::Motion { .. }))
        {
            self.pending.pop();
        }
        self.pending.push(event);
    }

    fn tap_key(&mut self, code: u32) {
        self.push(Input::Key { code, down: true });
        self.push(Input::Key { code, down: false });
    }

    fn cancel_focus_check(&mut self) {
        self.check_focus = false;
        self.awaiting_focus = false;
    }

    fn set_keyboard(&mut self, show: bool, tx: &mut Tx) {
        self.cancel_focus_check();
        if show {
            self.keyboard.get_or_insert_with(|| TextEdit::new(" "));
            tx.focus_when_shown("desktop-keyboard", false);
        } else {
            self.keyboard = None;
        }
    }

    fn key(&mut self, ev: &KeyEvent) {
        let shortcut = ev.mods.primary() || ev.mods.ctrl || ev.mods.alt;
        let letter = match &ev.key {
            Key::Text(t) if !shortcut => {
                self.push(Input::Text { value: t.clone() });
                return;
            }
            Key::Text(t) => t.chars().next(),
            Key::Command(c) => Some(*c),
            _ => None,
        };
        // Linux input codes for navigation keys and shortcuts on the remote host.
        let code = match ev.key {
            Key::Backspace => 14,
            Key::Tab => 15,
            Key::Enter => 28,
            Key::Home => 102,
            Key::Up => 103,
            Key::PageUp => 104,
            Key::Left => 105,
            Key::Right => 106,
            Key::End => 107,
            Key::Down => 108,
            Key::PageDown => 109,
            Key::Insert => 110,
            Key::Delete => 111,
            Key::Function(i @ 1..=10) => 58 + u32::from(i),
            Key::Function(i @ 11..=12) => 76 + u32::from(i),
            _ => {
                let Some(c) = letter else { return };
                let Some(i) = "1234567890-=\0\0qwertyuiop[]\0\0asdfghjkl;'`\0\\zxcvbnm,./"
                    .find(c.to_ascii_lowercase())
                else {
                    return;
                };
                i as u32 + 2
            }
        };
        let modifiers = [
            (
                ev.mods.primary() || ev.mods.ctrl || matches!(ev.key, Key::Command(_)),
                29,
            ),
            (ev.mods.shift, 42),
            (ev.mods.alt, 56),
        ];
        for (held, code) in modifiers {
            if held {
                self.push(Input::Key { code, down: true });
            }
        }
        self.tap_key(code);
        for (held, code) in modifiers.into_iter().rev() {
            if held {
                self.push(Input::Key { code, down: false });
            }
        }
    }
}

impl AppState {
    pub(super) fn open_viewer(&mut self, name: String, instance: String, tx: &mut Tx) {
        self.start_viewer(name, instance, None, tx);
    }

    pub(super) fn open_machine(&mut self, id: &str, tx: &mut Tx) {
        if !self.can_view_machine(id) { return; }
        let Some(machine) = self.machines.find(id) else { return };
        let name = machine.name.clone();
        self.close_popovers();
        self.start_viewer(name, id.to_owned(), Some(id.to_owned()), tx);
    }

    fn start_viewer(&mut self, name: String, instance: String, machine: Option<String>, tx: &mut Tx) {
        let viewer = Viewer {
            name,
            machine,
            zoom: 1.,
            ..Viewer::default()
        };
        self.send_cmd(viewer.command(Request::Open { instance }));
        self.desktops.viewer = Some(viewer);
        self.modal = ActiveModal::DesktopViewer;
        self.update_desktop_preview(tx);
    }

    pub(crate) fn disconnect_viewer(&mut self) {
        if let Some(mut v) = self.desktops.viewer.take()
            && let Some(ticket) = v.ticket.take()
        {
            self.send_cmd(v.command(Request::Close { ticket }));
        }
    }

    pub(crate) fn poll_viewer(&mut self, tx: &mut Tx) {
        let Some(v) = self.desktops.viewer.as_mut() else {
            return;
        };
        let Some(ticket) = v.ticket.clone() else {
            return;
        };
        // An idle stream still needs to renew the control lease. Video alone
        // must never keep a disconnected client's keyboard or mouse held.
        let renew = v.stream.is_some() && tx.clock() >= v.next;
        if !v.sending && (renew || v.login.pointer.is_some() || !v.pending.is_empty() || v.skydive.pending.is_some()) {
            if v.stream.is_some() {
                v.next = tx.clock() + if v.login.visible() { 0.06 } else { v.skydive.interval() };
                tx.wake_at(v.next);
            }
            v.sending = true;
            let events = std::mem::take(&mut v.pending);
            // Flush manual input before starting automation on a shared computer.
            let skydive = if v.machine.is_some() && !events.is_empty() && v.skydive.open() {
                None
            } else {
                v.skydive.next_command(tx.clock())
            };
            v.awaiting_focus = std::mem::take(&mut v.check_focus);
            let pointer = v.login.pointer.take();
            let cmd = v.command(Request::Input {
                pointer,
                revision: v.login.revision,
                check_focus: v.awaiting_focus.then_some(true),
                skydive,
                ticket: ticket.clone(),
                events,
            });
            self.send_cmd(cmd);
        }
        let v = self.desktops.viewer.as_mut().unwrap();
        if v.stream.is_none() && tx.clock() >= v.next && v.decoding.is_none() {
            v.next = f64::INFINITY;
            let cmd = v.command(Request::Frame {
                ticket,
                previous: v.hash.clone(),
            });
            self.send_cmd(cmd);
        }
    }

    pub(crate) fn receive_viewer(
        &mut self,
        id: Arc<()>,
        name: String,
        machine: Option<String>,
        result: Result<DesktopReply, String>,
        tx: &mut Tx,
    ) {
        let Some(v) = self
            .desktops
            .viewer
            .as_mut()
            .filter(|v| Arc::ptr_eq(&v.id, &id))
        else {
            // Closed before acquisition completed.
            if let Ok(reply) = result
                && reply.hash.is_none()
            {
                self.send_cmd(BackendCmd::ViewDesktop {
                    name,
                    machine,
                    id,
                    request: Request::Close {
                        ticket: reply.ticket,
                    },
                });
            }
            return;
        };
        match result {
            Err(error) => {
                v.skydive = Default::default();
                v.stream = None;
                if v.machine.is_some() {
                    v.frame = None;
                }
                v.login = Default::default();
                v.error = Some(error);
                v.pending.clear();
                if let Some(ticket) = v.ticket.take() {
                    let cmd = v.command(Request::Close { ticket });
                    self.send_cmd(cmd);
                }
            }
            Ok(reply) if v.error.is_none() => {
                if reply.hash.is_none() {
                    if v.machine.is_some() {
                        v.local_dive = reply.local_dive == Some(true);
                        if !v.local_dive && v.skydive.prompt == Some(Prompt::Dive) {
                            v.skydive.stop();
                        }
                    } else {
                        v.receive_login(&reply, tx);
                    }
                    v.skydive.receive(reply.skydive);
                }
                if let Some(hash) = reply.hash {
                    let changed = reply.jpeg.is_some();
                    if let Some(jpeg) = reply.jpeg
                        && let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(jpeg)
                    {
                        v.decoding = Some(self.image_cache.load(bytes));
                    }
                    v.hash = hash;
                    v.next = tx.clock() + if changed { 0.018 } else { 0.085 };
                    tx.wake_at(v.next);
                } else if v.ticket.is_none() {
                    v.ticket = Some(reply.ticket.clone());
                    if reply.stream == Some(true) {
                        let (handle, stop) = tokio::sync::oneshot::channel();
                        v.stream = Some(handle);
                        v.next = tx.clock() + 2.;
                        tx.wake_at(v.next);
                        self.send_cmd(BackendCmd::StreamDesktop {
                            name, machine, id, ticket: reply.ticket, stop,
                        });
                    }
                } else {
                    v.sending = false;
                    if v.awaiting_focus {
                        v.set_keyboard(reply.editable.unwrap_or(false), tx);
                    }
                }
                tx.request_poll();
            }
            _ => {}
        }
    }

    pub(crate) fn viewer_ready(&mut self, id: Arc<()>, pixels: Pixels) {
        if let Some(v) = &mut self.desktops.viewer
            && Arc::ptr_eq(&v.id, &id) && v.stream.is_some()
        {
            v.frame = Some(pixels);
        }
    }

    pub(crate) fn finish_viewer_frame(&mut self) -> bool {
        let Some(v) = &mut self.desktops.viewer else {
            return false;
        };
        let Some(frame) = v.decoding.take_if(|i| i.is_ready()) else {
            return false;
        };
        if frame.error().is_some() {
            v.error = Some("Could not display the desktop".into());
        } else {
            v.frame = Some(frame.pixels().clone());
        }
        true
    }

    fn remote(&mut self, tx: &mut Tx, f: impl FnOnce(&mut Viewer)) {
        if let Some(v) = &mut self.desktops.viewer
            && v.frame.is_some()
            && v.error.is_none()
            && (!v.login.visible() || v.skydive.open())
        {
            f(v);
            if v.pending.len() > 256 {
                v.pending.clear();
                v.pending.push(Input::Release);
            }
            tx.request_poll();
        }
    }

    pub(super) fn viewer_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        if self.desktops.viewer.as_ref().is_some_and(|v| v.login.visible()) {
            if ev.key != Key::Escape { return false; }
            self.close_modal();
        } else if self.desktops.viewer.as_ref().is_some_and(|v| v.skydive.open()) {
            if ev.key != Key::Escape { return false; }
            skydive::stop(self, tx);
        } else if ev.key == Key::Escape {
            self.close_modal();
        } else {
            self.remote(tx, |v| v.key(ev));
        }
        true
    }
}

fn button(glyph: &'static Icon, label: &str, phone: bool) -> IconButton {
    IconButton::new(glyph)
        .variant(IconButtonVariant::Ghost)
        .label(label)
        .side(if phone { 40. } else { 34. })
}

pub(super) fn show(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let Some(v) = &s.desktops.viewer else { return };
    let phone = is_phone(cx);
    let full = phone || v.maximized;
    let (vw, vh) = cx.window_size();
    let [top, right, bottom, left] = cx.safe_area();
    let top = top.max(cx.chrome_insets().top);
    let available = (vh - top - bottom.max(cx.keyboard_inset())).max(1.);
    let header = if phone { 54. } else { 44. };
    let inset = if full { 0. } else { 10. };
    let w = (vw - left - right - if full { 0. } else { 64. }).max(1.);
    let prompt = v.login.visible();
    let takeover = v.skydive.takeover();
    let activity = v.skydive.activity().filter(|_| !prompt);
    let rail = if activity.is_some() && w >= 820. {
        274.
    } else {
        0.
    };
    let w = w - rail;
    let composer = v.skydive.height(w < 550.);
    let h = (available - header - composer - if full { 0. } else { 64. }).max(1.);
    let below = if activity.is_some() && rail == 0. {
        (available * 0.39).min(h * 0.5).min(320.)
    } else {
        0.
    };
    let h = h - below;
    let (iw, ih) = v.frame.as_ref().map(Pixels::size).unwrap_or((16, 9));
    let aspect = iw as f32 / ih as f32;
    let w = if full {
        w
    } else if prompt {
        w.min(620.)
    } else {
        w.min(1228.).min(h * aspect)
    };
    let h = if full { h } else if prompt { h.min(380.) } else { w / aspect };
    let feedback = v.skydive.status.as_ref().filter(|status| {
        v.machine.is_some() && !v.skydive.open() && !status.active && !status.message.is_empty()
    });
    let mut bar = row()
        .w_full()
        .h(header)
        .center_y()
        .px(if full { 12. } else { 4. })
        .gap(6.)
        .child(sidebar::dot(if v.error.is_some() {
            k.c.danger.fg
        } else if takeover {
            k.c.bg_accent
        } else {
            k.c.success.icon
        }))
        .child(
            text(feedback.map_or(&v.name, |status| &status.message))
                .font(k.ty.ui)
                .color(if feedback.is_some() { k.c.warning.fg } else { k.c.text_base })
                .grow(1.)
                .min_w(0.)
                .truncate(),
        );
    if takeover {
        bar = bar.child(
            Badge::new("Nako took over · Dive paused")
                .variant(BadgeVariant::Accent)
                .build(k)
                .key("takeover-badge"),
        );
    }
    if v.skydive.status.is_some() && (!prompt || v.skydive.open())
        && (v.machine.is_none() || v.frame.is_some())
    {
        if v.local_dive && !v.skydive.open() {
            bar = bar.child(
                button(&icons::MESSAGE_SQUARE, "Ask Nako in a private chat", phone)
                    .on_press(|s: &mut AppState, tx: &mut Tx| skydive::open(s, Prompt::PrivateChat, tx))
                    .help("Ask Nako in a private chat")
                    .build(k)
                    .key("machine-chat"),
            );
        }
        bar = bar.child(v.skydive.button(k, v.primary_prompt()).key("skydive-toggle"));
    }
    if !prompt && !v.skydive.open() && (phone || (full && cx.touch_controls())) {
        let show = cx.keyboard_inset() <= 0.;
        bar = bar.child(
            button(&icons::DESKTOP_KEYBOARD, "Keyboard", true)
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    if let Some(v) = &mut s.desktops.viewer {
                        v.set_keyboard(show, tx);
                    }
                })
                .build(k)
                .key("desktop-keyboard-toggle"),
        );
    }
    let zoomed = v.zoom > 1.;
    if !prompt {
        bar = bar.child(
            button(
                if phone {
                    &icons::SEARCH
                } else if full {
                    &icons::WIN_MAXIMIZE
                } else {
                    &icons::EXPAND_DESKTOP
                },
                if phone {
                    if zoomed { "Fit" } else { "Zoom" }
                } else if full {
                    "Restore"
                } else {
                    "Maximize"
                },
                phone,
            )
            .on_press(move |s: &mut AppState| {
                if let Some(v) = &mut s.desktops.viewer {
                    v.cancel_focus_check();
                    if phone {
                        v.zoom = if zoomed { 1. } else { 3. };
                    } else {
                        v.maximized = !v.maximized;
                    }
                    v.pan = [0., 0.];
                }
            })
            .build(k),
        );
    }
    bar = bar.child(
        button(&icons::CLOSE, "Close desktop", phone)
            .on_press(AppState::close_modal)
            .build(k),
    );
    let mut viewport = el().size(w, h).radius(inset).clip_rounded(inset).center();
    if takeover && !prompt && v.error.is_none() {
        viewport = viewport.border(2.5, k.c.bg_accent);
    }
    if let Some(error) = &v.error {
        viewport = viewport.child(text(error).font(k.ty.ui).color(k.c.text_muted).wrap());
    } else if prompt {
        viewport = viewport.child(v.login.panel(k, w, h));
    } else if let Some(frame) = &v.frame {
        // Don't dismiss and reopen the IME when switching fields. After Android Back,
        // let the press blur the hidden editor so a new tap can request focus again.
        viewport = viewport.child(
            screen(v, frame, w, h, aspect, phone).preserve_focus_on_press(cx.keyboard_inset() > 0.),
        );
    } else {
        viewport = viewport.child(Loader::new().size(24.).color(k.c.icon_muted).build(k));
    }
    let mut content = col().key("desktop-content").w(w).child(viewport);
    if let Some(rows) = activity
        && below > 0.
    {
        content = content.child(skydive::activity_panel(k, rows, w, below, true, v.skydive.private_chat(), takeover));
    }
    if v.skydive.open() {
        content = content.child(v.skydive.composer(k, w, prompt).key("dive-composer"));
    }
    // Keep the screen under the same parent when takeover hides the rail,
    // otherwise the pointer capture (and button release) can be lost.
    if v.machine.is_some() || rail > 0. {
        content = row().key("desktop-with-activity").child(content);
        if let Some(rows) = activity.filter(|_| rail > 0.) {
            content = content.child(skydive::activity_panel(k, rows, rail, h + composer, false, v.skydive.private_chat(), takeover));
        }
    }
    let mut panel = col()
        .key("desktop-panel")
        .w(w + rail + 2. * inset)
        .px(inset)
        .pb(inset)
        .radius(inset * 2.)
        .fill(k.c.bg_base)
        .child(bar)
        .child(content);
    if !prompt && let Some(edit) = &v.keyboard {
        // Keep an editable sentinel for IMEs that report Backspace only as a deletion.
        let keyboard = TextInput::new("desktop-keyboard", edit)
            .width(Some(64.))
            .plain()
            .secure()
            .label("Desktop keyboard")
            .on_edit(|s: &mut AppState| {
                s.desktops
                    .viewer
                    .as_mut()
                    .unwrap()
                    .keyboard
                    .as_mut()
                    .unwrap()
            })
            .on_change(|s: &mut AppState, tx| {
                s.remote(tx, |v| {
                    let Some(edit) = &mut v.keyboard else { return };
                    let old = std::mem::replace(edit, TextEdit::new(" "));
                    if old.text.is_empty() {
                        v.tap_key(14);
                    } else {
                        v.push(Input::Text {
                            value: old.text.strip_prefix(' ').unwrap_or(&old.text).into(),
                        });
                    }
                })
            })
            .on_submit(|s: &mut AppState, tx| s.remote(tx, |v| v.tap_key(28)))
            .build(k)
            .absolute(0., 0.);
        // A transparent or zero-width editor cannot receive focus. Clip its paint instead.
        panel = panel.child(el().absolute(0., 0.).size(0., 0.).clip_rounded(0.).child(keyboard));
    }
    layer.push(
        col()
            .key("desktop-viewer")
            .absolute(0., 0.)
            .w_full()
            .h_full()
            .pt(top)
            .pl(left)
            .pr(right)
            .pb(bottom.max(cx.keyboard_inset()))
            .fill(Color::BLACK.alpha(0.64))
            .center()
            .focusable(true)
            .autofocus()
            .no_focus_ring()
            .modal_tx(false, |s: &mut AppState, _| s.close_modal())
            .child(panel),
    );
}

fn screen(v: &Viewer, frame: &Pixels, w: f32, h: f32, aspect: f32, phone: bool) -> El {
    let width = w.min(h * aspect) * v.zoom;
    let height = width / aspect;
    let mx = ((width - w) / 2.).max(0.);
    let my = ((height - h) / 2.).max(0.);
    let x = v.pan[0].clamp(-mx, mx);
    let y = v.pan[1].clamp(-my, my);
    let motion = |x: f32, y: f32, w: f32, h: f32| Input::Motion {
        x: (65535. * (x / w).clamp(0., 1.)).round() as u32,
        y: (65535. * (y / h).clamp(0., 1.)).round() as u32,
    };
    el().key("desktop-screen")
        .absolute((w - width) / 2. + x, (h - height) / 2. + y)
        .size(width, height)
        .pixels_fit(frame, SurfaceFit::Fit)
        .on_magnify(|s: &mut AppState, e, tx| {
            s.remote(tx, |v| {
                v.cancel_focus_check();
                v.zoom = (v.zoom * (1. + e.delta)).clamp(1., 5.);
                if v.zoom == 1. {
                    v.pan = [0., 0.];
                }
            });
            tx.instant();
            true
        })
        .on_wheel(move |s: &mut AppState, e, tx| {
            s.remote(tx, |v| {
                v.push(motion(e.x, e.y, width, height));
                v.push(Input::Scroll {
                    dx: -f64::from(e.dx),
                    dy: -f64::from(e.dy),
                });
            });
            true
        })
        .on_pointer_move_local(move |s: &mut AppState, p, tx| {
            if !phone && !p.pressing {
                s.remote(tx, |v| {
                    if v.machine.is_none() || !v.skydive.open() {
                        v.push(motion(p.x, p.y, p.w, p.h));
                    }
                });
            }
        })
        .on_secondary_press_local(move |s: &mut AppState, p, tx| {
            s.remote(tx, |v| {
                v.push(motion(p.x, p.y, p.w, p.h));
                v.push(Input::Button {
                    right: true,
                    down: true,
                });
                v.push(Input::Button {
                    right: true,
                    down: false,
                });
            })
        })
        .on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
            s.remote(tx, |v| {
                if d.cancelled() {
                    v.push(Input::Release);
                    return;
                }
                // Closing the composer during takeover resizes the surface. A click
                // must still release at the original point, not drag across the screen.
                let point = if v.machine.is_some() {
                    if matches!(d.phase, Phase::Down) {
                        d.set_data_rect([d.x, d.y, d.w, d.h]);
                    }
                    let [x, y, w, h] = d.data_rect();
                    motion(x + d.dx, y + d.dy, w, h)
                } else {
                    motion(d.x, d.y, d.w, d.h)
                };
                if phone || d.touch() {
                    if matches!(d.phase, Phase::Down) {
                        v.cancel_focus_check();
                        d.set_data_xy([x, y]);
                    }
                    if d.dx.hypot(d.dy) > 5. {
                        d.data = 1.;
                    }
                    if d.data != 0. {
                        let [x, y] = d.data_xy();
                        if mx > 0. || my > 0. {
                            v.pan = [(x + d.dx).clamp(-mx, mx), (y + d.dy).clamp(-my, my)];
                        } else {
                            v.push(point);
                            v.push(Input::Scroll {
                                dx: 0.,
                                dy: f64::from(y - d.dy),
                            });
                            d.set_data_xy([0., d.dy]);
                        }
                    } else if matches!(d.phase, Phase::Up) {
                        v.check_focus = v.machine.is_none() && !v.skydive.open()
                            && (phone || v.maximized) && d.touch();
                        v.push(point);
                        v.push(Input::Button {
                            right: false,
                            down: true,
                        });
                        v.push(Input::Button {
                            right: false,
                            down: false,
                        });
                    }
                } else {
                    v.push(point);
                    if !matches!(d.phase, Phase::Move) {
                        v.push(Input::Button {
                            right: false,
                            down: matches!(d.phase, Phase::Down),
                        });
                    }
                }
            });
            tx.instant();
        })
}
