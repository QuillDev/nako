use super::*;
use crate::contracts::{SkydiveCommand, SkydiveStatus};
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
}

pub(super) fn toggle(s: &mut AppState, tx: &mut Tx) {
    s.remote(tx, |v| {
        v.cancel_focus_check();
        v.keyboard = None;
        let c = &mut v.skydive;
        c.open = !c.open;
        if !c.open {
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
        c.pending = Some(if c.nako {
            SkydiveCommand::Nako { text }
        } else {
            SkydiveCommand::Direct { text }
        });
        c.waiting = true;
    });
    tx.focus_when_shown("skydive-prompt", false);
}

impl Controls {
    pub fn receive(&mut self, status: Option<SkydiveStatus>) {
        if status.is_none() {
            *self = Self::default();
            return;
        }
        if self.waiting && self.pending.is_none() {
            self.waiting = false;
            if status.as_ref().is_some_and(|s| s.active) {
                self.input = TextEdit::default();
            }
        }
        self.status = status;
    }

    pub fn height(&self) -> f32 {
        if self.open { 100. } else { 0. }
    }

    pub fn button(&self, k: &Kit) -> El {
        let live = self.waiting || self.status.as_ref().is_some_and(|s| s.active);
        let mut button = Button::new(if live {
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

    pub fn composer(&self, k: &Kit, width: f32) -> El {
        let status = self.status.as_ref().unwrap();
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
                    .disabled((status.active || self.waiting) && self.nako != nako)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        s.remote(tx, |v| v.skydive.nako = nako)
                    })
                    .build(k),
            );
        }
        let message = if status.message.is_empty() && self.nako {
            "Send to share with OpenAI and your Nako model. Screenshots stay in chat."
        } else if status.message.is_empty() {
            "Send to share this desktop with OpenAI."
        } else {
            &status.message
        };
        modes = modes.child(
            text(message)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .grow(1.)
                .min_w(0.)
                .wrap()
                .max_lines(2)
                .pl(6.),
        );
        let submit = IconButton::new(&icons::ARROW_UP)
            .variant(IconButtonVariant::Submit)
            .side(32.)
            .label("Send instruction")
            .disabled(self.waiting || self.input.text.trim().is_empty())
            .on_press(send)
            .build(k);
        let width = (width - 24.).clamp(1., 680.);
        let field = TextInput::new("skydive-prompt", &self.input)
            .width(Some(width))
            .height(44.)
            .label("Skydive instruction")
            .placeholder(if self.nako {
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
            .h(self.height())
            .center()
            .child(col().w(width).gap(6.).child(modes).child(field))
    }
}
