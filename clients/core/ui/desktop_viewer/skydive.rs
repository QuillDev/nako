use super::*;
use crate::contracts::{SkydiveCommand, SkydiveStatus};
use crate::skydive_audio::Call;
use rune::icon;
use rune_kit::{Button, ButtonVariant, ControlSize};

#[derive(Default)]
pub(super) struct Controls {
    pub status: Option<SkydiveStatus>,
    pub pending: Option<SkydiveCommand>,
    pub open: bool,
    nako: bool,
    input: TextEdit,
    waiting: bool,
    call: Option<Call>,
    error: Option<String>,
}

pub(super) fn toggle(s: &mut AppState, tx: &mut Tx) {
    s.remote(tx, |v| {
        v.cancel_focus_check();
        v.keyboard = None;
        let c = &mut v.skydive;
        c.open = !c.open;
        c.error = None;
        c.call = None;
        if !c.open {
            c.waiting = false;
            c.pending = Some(SkydiveCommand::Stop);
            c.input = TextEdit::default();
        }
    });
    if s.desktops.viewer.as_ref().is_some_and(|v| v.skydive.open) {
        tx.focus_when_shown("skydive-prompt", false);
    }
}

fn send(s: &mut AppState, tx: &mut Tx) {
    s.remote(tx, |v| {
        let c = &mut v.skydive;
        let text = c.input.text.trim().to_owned();
        if text.is_empty() || c.pending.is_some() || c.waiting || !c.open {
            return;
        }
        if c.call.as_ref().is_some_and(|call| !call.ready) {
            return;
        }
        c.error = None;
        c.pending = Some(if c.nako {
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
        } else if c.open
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
        if self.call.is_some() { 0.06 } else if self.open { 0.3 } else { 2. }
    }

    pub fn next_command(&mut self, now: f64) -> Option<SkydiveCommand> {
        let Some(call) = self.call.as_mut() else {
            return self.pending.take();
        };
        let text = match self.pending.take() {
            Some(SkydiveCommand::Direct { text } | SkydiveCommand::Nako { text }) => Some(text),
            _ => None,
        };
        let audio = self.status.as_mut()?.audio.take();
        match call.exchange(now, audio) {
            Ok(None) => None,
            Ok(Some(_)) if !call.started => {
                call.started = true;
                Some(if self.nako {
                    SkydiveCommand::GuidedCall
                } else {
                    SkydiveCommand::Call
                })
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

    pub fn height(&self, narrow: bool) -> f32 {
        if !self.open {
            0.
        } else if narrow {
            138.
        } else {
            100.
        }
    }

    pub fn button(&self, k: &Kit) -> El {
        let live =
            self.call.is_some() || self.waiting || self.status.as_ref().is_some_and(|s| s.active);
        let mut button = Button::new(if self.call.is_some() {
            "Hang up"
        } else if live {
            "Stop Skydive"
        } else if self.open {
            "Cancel"
        } else {
            "Skydive"
        })
        .variant(ButtonVariant::Outline)
        .on_press(toggle);
        if live {
            button = button.leading(icon(&icons::STOP_SQUARE, 12.).color(k.c.danger.fg));
        }
        button.build(k)
    }

    pub fn composer(&self, k: &Kit, width: f32, private: bool) -> El {
        let status = self.status.as_ref().unwrap();
        let connecting = self.call.as_ref().is_some_and(|call| !call.ready);
        let mut modes = row().gap(4.).center_y().w_full();
        for (label, nako) in [("Direct", false), ("Nako", true)] {
            modes = modes.child(
                Button::new(label)
                    .variant(if self.nako == nako {
                        ButtonVariant::Submit
                    } else {
                        ButtonVariant::Ghost
                    })
                    .pressed(self.nako == nako)
                    .control_size(ControlSize::Small)
                    .disabled(
                        (status.active || self.waiting || self.call.is_some()) && self.nako != nako,
                    )
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        s.remote(tx, |v| {
                            v.skydive.nako = nako;
                            v.skydive.error = None;
                        })
                    })
                    .build(k),
            );
        }
        if self.call.is_some() || !status.active {
            let label = match &self.call {
                None => "Call",
                Some(call) if call.muted => "Unmute",
                Some(_) => "Mute",
            };
            modes = modes.child(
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
        let guided;
        let message = if let Some(error) = &self.error {
            error
        } else if private {
            if status.message.starts_with("Couldn’t") {
                "Sharing paused · Type or tap to choose an account"
            } else {
                "Sharing paused · Only Nako handles the login"
            }
        } else if connecting {
            "Connecting…"
        } else if let Some(call) = &self.call
            && self.nako
        {
            let mic = if call.muted { "Mic muted" } else { "Mic live" };
            guided = format!("{mic} · {}", status.message);
            &guided
        } else if self.call.as_ref().is_some_and(|c| c.muted) {
            if status.message.starts_with("Unmute") { &status.message } else { "Mic muted" }
        } else if self.call.is_some() {
            guided = format!("Mic live · OpenAI · {}", status.message);
            &guided
        } else if status.message.is_empty() && self.nako {
            "OpenAI sees the desktop. Screenshots stay in chat. Call sends speech to Nako."
        } else if status.message.is_empty() {
            "OpenAI can see and control this desktop. Call also shares your mic."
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
            col().w_full().gap(4.).child(modes).child(notice)
        } else {
            modes.child(notice.grow(1.).min_w(0.).pl(6.))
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
            .label("Skydive instruction")
            .placeholder(if private {
                "Answer Nako"
            } else if self.nako {
                "Ask Nako to guide Skydive"
            } else {
                "Tell Skydive what to do"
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
