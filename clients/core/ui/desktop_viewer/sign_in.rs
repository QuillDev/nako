use super::*;
use crate::contracts::{AccountChoice, AccountPointer};
use rune::ScrollSpec;
use rune_kit::{Button, ButtonVariant};

#[derive(Default)]
pub(super) struct Login {
    pub(super) revision: Option<u32>,
    origin: Option<String>,
    choice: Option<AccountChoice>,
    pub(super) pointer: Option<AccountPointer>,
    ready: f64,
}

impl Viewer {
    pub(super) fn receive_login(&mut self, reply: &DesktopReply, tx: &mut Tx) {
        if self.login.revision == reply.revision
            && self.login.origin == reply.signing_in
            && self.login.choice == reply.choice
        {
            return;
        }
        self.set_keyboard(false, tx);
        self.pending.clear();
        self.skydive.handoff();
        self.login = Login {
            revision: reply.revision,
            origin: reply.signing_in.clone(),
            choice: reply.choice.clone(),
            ready: tx.clock() + 0.4,
            ..Login::default()
        };
        self.next = tx.clock();
    }
}

fn point(s: &mut AppState, tx: &mut Tx, id: &str, index: u32, select: bool) {
    let Some(v) = &mut s.desktops.viewer else {
        return;
    };
    if v.login.choice.as_ref().is_none_or(|choice| choice.id != id)
        || v.login.pointer.as_ref().is_some_and(|p| p.select)
        || (select && tx.clock() < v.login.ready)
    {
        return;
    }
    v.login.pointer = Some(AccountPointer {
        id: id.to_owned(),
        index,
        select,
    });
    tx.request_poll();
}

impl Login {
    pub(super) fn visible(&self) -> bool {
        self.origin.is_some()
    }
    pub(super) fn panel(&self, k: &Kit, w: f32, h: f32) -> El {
        let width = (w - 36.).clamp(1., 400.);
        let title = if self.choice.is_some() {
            "Which account?"
        } else {
            "Signing in privately…"
        };
        let mut body = col()
            .w(width)
            .gap(12.)
            .child(text(title).font(k.ty.ui_medium).color(k.c.text_base))
            .child(
                text(self.origin.as_deref().unwrap_or_default())
                    .font(k.ty.mono)
                    .color(k.c.text_muted)
                    .w_full()
                    .wrap(),
            );
        if let Some(choice) = &self.choice {
            for (i, account) in choice.accounts.iter().enumerate() {
                let id = choice.id.clone();
                let click = id.clone();
                body = body.child(
                    Button::new(format!("{}. {account}", i + 1))
                        .variant(ButtonVariant::Outline)
                        .on_press(move |s: &mut AppState, tx: &mut Tx| {
                            point(s, tx, &click, i as u32, true)
                        })
                        .build(k)
                        .w_full()
                        .on_hover_change(move |s: &mut AppState, over, tx| {
                            point(s, tx, &id, if over { i as u32 } else { u32::MAX }, false)
                        }),
                );
            }
            let id = choice.id.clone();
            body = body.child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        point(s, tx, &id, u32::MAX, true)
                    })
                    .build(k),
            );
        }
        body.max_h((h - 20.).max(1.)).scroll(ScrollSpec::default())
    }
}
