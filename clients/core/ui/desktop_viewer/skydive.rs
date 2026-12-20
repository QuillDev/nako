use super::*;
use crate::contracts::{SkydiveActivity, SkydiveCommand, SkydiveState, SkydiveStatus};
use crate::skydive_audio::Call;
use rune::{ScrollSpec, icon};
use rune_kit::{Button, ButtonVariant, ControlSize};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Prompt {
    Dive,
    PrivateChat,
}

#[derive(Default)]
pub(super) struct Controls {
    pub status: Option<SkydiveStatus>,
    pub pending: Option<SkydiveCommand>,
    pub prompt: Option<Prompt>,
    input: TextEdit,
    waiting: bool,
    call: Option<Call>,
    error: Option<String>,
}

pub(super) fn open(s: &mut AppState, prompt: Prompt, tx: &mut Tx) {
    s.remote(tx, |v| {
        if v.skydive.open() || (prompt != v.primary_prompt() && !v.local_dive) {
            return;
        }
        v.cancel_focus_check();
        v.keyboard = None;
        v.skydive.prompt = Some(prompt);
    });
    tx.focus_when_shown("skydive-prompt", false);
}

pub(super) fn stop(s: &mut AppState, tx: &mut Tx) {
    s.remote(tx, |v| v.skydive.stop());
}

fn send(s: &mut AppState, tx: &mut Tx) {
    s.remote(tx, |v| {
        let c = &mut v.skydive;
        let text = c.input.text.trim().to_owned();
        if text.is_empty() || c.pending.is_some() || c.waiting || !c.open() {
            return;
        }
        if c.call.as_ref().is_some_and(|call| !call.ready) {
            return;
        }
        c.error = None;
        c.pending = Some(if c.private_chat() {
            SkydiveCommand::Nako { text }
        } else {
            SkydiveCommand::Direct { text }
        });
        c.waiting = true;
    });
    tx.focus_when_shown("skydive-prompt", false);
}

fn voice(s: &mut AppState, tx: &mut Tx) {
    let now = tx.clock();
    s.remote(tx, |v| {
        let c = &mut v.skydive;
        if let Some(call) = &mut c.call {
            if let Err(error) = call.toggle_mute() {
                c.failed(error);
            }
        } else if c.prompt == Some(Prompt::Dive)
            && !c.waiting
            && c.pending.is_none()
            && c.status.as_ref().is_some_and(|status| !status.active)
        {
            c.error = None;
            match Call::open(now) {
                Ok(call) => c.call = Some(call),
                Err(error) => c.error = Some(error),
            }
        }
        v.next = now;
    });
}

impl Controls {
    pub fn open(&self) -> bool {
        self.prompt.is_some()
    }

    pub fn private_chat(&self) -> bool {
        self.prompt == Some(Prompt::PrivateChat)
    }

    pub fn takeover(&self) -> bool {
        self.status
            .as_ref()
            .is_some_and(|s| s.active && s.takeover == Some(true))
    }

    pub(super) fn stop(&mut self) {
        self.call = None;
        self.prompt = None;
        self.error = None;
        self.waiting = false;
        self.input = TextEdit::default();
        self.pending = Some(SkydiveCommand::Stop);
    }

    pub(super) fn handoff(&mut self) {
        if !matches!(self.pending, Some(SkydiveCommand::Stop)) {
            self.pending = None;
        }
        self.input = TextEdit::default();
        self.waiting = false;
        if let Some(call) = &mut self.call {
            // Drain any mic samples captured before the handoff boundary.
            if let Err(error) = call.exchange(0., None) {
                self.failed(error);
            }
        }
    }

    fn failed(&mut self, error: String) {
        self.call = None;
        self.waiting = false;
        self.error = Some(error);
        self.pending = Some(SkydiveCommand::Stop);
    }

    pub fn interval(&self) -> f64 {
        if self.call.is_some() { 0.06 } else if self.open() { 0.3 } else { 2. }
    }

    pub fn next_command(&mut self, now: f64) -> Option<SkydiveCommand> {
        let Some(call) = self.call.as_mut() else {
            return self.pending.take();
        };
        let text = match self.pending.take() {
            Some(SkydiveCommand::Direct { text }) => Some(text),
            _ => None,
        };
        let audio = self.status.as_mut()?.audio.take();
        match call.exchange(now, audio) {
            Ok(None) => None,
            Ok(Some(_)) if !call.started => {
                call.started = true;
                Some(SkydiveCommand::Call)
            }
            Ok(Some(pcm)) => Some(SkydiveCommand::Audio {
                pcm: (!call.muted).then_some(pcm),
                text,
            }),
            Err(error) => {
                self.failed(error);
                self.pending.take()
            }
        }
    }

    pub fn receive(&mut self, status: Option<SkydiveStatus>) {
        if status.is_none() {
            *self = Self::default();
            return;
        }
        if self.call.as_ref().is_some_and(|call| call.started) && !status.as_ref().unwrap().active {
            self.call = None;
            self.pending = None;
        }
        if self.waiting && self.pending.is_none() {
            self.waiting = false;
            if status.as_ref().is_some_and(|s| s.active) {
                self.input = TextEdit::default();
            }
        }
        self.status = status;
    }

    pub fn activity(&self) -> Option<&[SkydiveActivity]> {
        let status = self.status.as_ref().filter(|s| self.open() && s.active)?;
        status.activity.as_deref().filter(|items| !self.private_chat() || !items.is_empty())
    }

    pub fn height(&self, narrow: bool) -> f32 {
        if !self.open() {
            0.
        } else if narrow {
            138.
        } else {
            100.
        }
    }

    pub fn button(&self, k: &Kit, entry: Prompt) -> El {
        let live = self.call.is_some() || self.waiting
            || (self.open() && self.status.as_ref().is_some_and(|s| s.active));
        let mut button = Button::new(if self.call.is_some() {
            "Hang up"
        } else if live {
            if self.private_chat() { "Stop Nako" } else { "Stop Dive" }
        } else if self.open() {
            "Cancel"
        } else if entry == Prompt::PrivateChat {
            "Ask Nako"
        } else {
            "Dive"
        })
        .variant(ButtonVariant::Outline);
        button = if self.open() {
            button.on_press(stop)
        } else {
            button.on_press(move |s: &mut AppState, tx: &mut Tx| open(s, entry, tx))
        };
        if live {
            button = button.leading(icon(&icons::STOP_SQUARE, 12.).color(k.c.danger.fg));
        }
        button.build(k)
    }

    pub fn composer(&self, k: &Kit, width: f32, private: bool) -> El {
        let status = self.status.as_ref().unwrap();
        let connecting = self.call.as_ref().is_some_and(|call| !call.ready);
        let mut options = row().gap(4.).center_y().w_full();
        if !self.private_chat() && (self.call.is_some() || !status.active) {
            let label = match &self.call {
                None => "Call",
                Some(call) if call.muted => "Unmute",
                Some(_) => "Mute",
            };
            options = options.child(
                Button::new(label)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .leading(icon(&icons::MIC, 14.).color(
                        if self.call.as_ref().is_some_and(|c| !c.muted) {
                            k.c.success.icon
                        } else {
                            k.c.icon_muted
                        },
                    ))
                    .disabled(
                        self.call.as_ref().is_some_and(|c| !c.started)
                            || (self.call.is_none() && self.waiting),
                    )
                    .on_press(voice)
                    .build(k),
            );
        }
        let takeover = self.takeover();
        let guided;
        let message = if let Some(error) = &self.error {
            error
        } else if takeover {
            if self.call.as_ref().is_some_and(|c| c.muted) {
                if status.message.is_empty() {
                    "Nako took over · Mic muted"
                } else {
                    guided = format!("Mic muted · {}", status.message);
                    &guided
                }
            } else if self.call.is_some() {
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
        } else if self.private_chat() && status.message.is_empty() {
            "Start a private chat with access to this computer."
        } else if connecting {
            "Connecting…"
        } else if self.call.as_ref().is_some_and(|c| c.muted) {
            if status.message.starts_with("Unmute") { &status.message } else { "Mic muted" }
        } else if self.call.is_some() {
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
            .disabled(connecting || self.waiting || self.input.text.trim().is_empty())
            .on_press(send)
            .build(k);
        let width = (width - 24.).clamp(1., 680.);
        let field = TextInput::new("skydive-prompt", &self.input)
            .width(Some(width))
            .height(44.)
            .label(if self.private_chat() || takeover { "Nako instruction" } else { "Dive instruction" })
            .placeholder(if takeover {
                "Message Nako (or type cancel)"
            } else if private {
                "Answer Nako"
            } else if self.private_chat() {
                "Ask Nako to do something"
            } else {
                "Tell Dive what to do"
            })
            .on_edit(|s: &mut AppState| &mut s.desktops.viewer.as_mut().unwrap().skydive.input)
            .on_submit(send)
            .read_only(self.waiting)
            .trailing(submit)
            .build(k);
        col()
            .w_full()
            .h(self.height(narrow))
            .center()
            .child(col().w(width).gap(6.).child(options).child(field))
    }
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
