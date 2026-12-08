use crate::icons;
use crate::state::AppState;
use crate::theme::NakoColors;
use crate::ui::{avatar_el, needs_custom_window_controls, window_controls};
use rune::{Cx, El, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner, TextInput};

pub fn connect_screen(s: &AppState, k: &Kit, c: &NakoColors, cx: &mut Cx<AppState>) -> El {
    let insets = cx.chrome_insets();
    let top_bar = drag_bar(c, insets.height.max(40.0), insets.leading);

    let mut form = col()
        .key("connect-form")
        .w(360.0)
        .gap(14.0)
        .padding(24.0)
        .radius(14.0)
        .fill(c.card)
        .border(1.0, c.border)
        .child(
            row().center_y().gap(10.0).child(avatar_el(s, 32.0)).child(
                col()
                    .gap(2.0)
                    .child(text("Nako Portal").font(k.ty.body_medium).color(c.fg))
                    .child(
                        text("Rune desktop canary")
                            .font(k.ty.text_small)
                            .color(c.muted_fg),
                    ),
            ),
        )
        .child(
            col()
                .gap(6.0)
                .child(
                    text("Portal server")
                        .font(k.ty.small_medium)
                        .color(c.muted_fg),
                )
                .child(
                    TextInput::new(&s.origin_input)
                        .width(None)
                        .placeholder("https://portal.nako.bot")
                        .label("Portal server URL")
                        .on_edit(|s: &mut AppState| &mut s.origin_input)
                        .on_submit(|s: &mut AppState, _| s.submit_origin())
                        .build(k),
                ),
        );

    if let Some(ref err) = s.auth_error {
        form = form.child(text(err).font(k.ty.text_small).color(c.destructive).wrap());
    }

    form = form.child(
        row().justify_end().child(
            Button::new("Continue")
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.submit_origin())
                .build(k),
        ),
    );

    col()
        .key("connect-screen")
        .w_full()
        .h_full()
        .fill(c.bg)
        .child(top_bar)
        .child(col().grow(1.0).w_full().center().child(form))
}

pub fn signin_screen(s: &AppState, k: &Kit, c: &NakoColors, cx: &mut Cx<AppState>) -> El {
    let insets = cx.chrome_insets();
    let top_bar = drag_bar(c, insets.height.max(40.0), insets.leading);

    let mut card = col()
        .key("signin-card")
        .w(380.0)
        .gap(14.0)
        .padding(24.0)
        .radius(14.0)
        .fill(c.card)
        .border(1.0, c.border)
        .child(
            row()
                .center_y()
                .gap(10.0)
                .child(avatar_el(s, 32.0))
                .child(
                    col()
                        .gap(2.0)
                        .child(text("Sign in to Nako").font(k.ty.body_medium).color(c.fg))
                        .child(text(s.origin_str()).font(k.ty.text_small).color(c.muted_fg)),
                ),
        )
        .child(
            text("Approve sign-in in your browser using your passkey. Your session will link back to this app automatically.")
                .font(k.ty.text_small)
                .color(c.muted_fg)
                .wrap(),
        );

    if let Some(ref err) = s.auth_error {
        card = card.child(text(err).font(k.ty.text_small).color(c.destructive).wrap());
    }

    let actions = if s.signing_in {
        row()
            .center_y()
            .justify_between()
            .gap(10.0)
            .child(
                row()
                    .center_y()
                    .gap(8.0)
                    .child(Spinner::new().build(k))
                    .child(
                        text("Waiting for browser...")
                            .font(k.ty.text_small)
                            .color(c.muted_fg),
                    ),
            )
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.cancel_signin())
                    .build(k),
            )
    } else {
        row()
            .center_y()
            .justify_between()
            .gap(8.0)
            .child(
                Button::new("Change server")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.change_server())
                    .build(k),
            )
            .child(
                Button::new("Sign in with browser")
                    .variant(ButtonVariant::Submit)
                    .leading(icon(&icons::EXTERNAL, 14.0).color(c.primary_fg))
                    .on_press(|s: &mut AppState| s.start_browser_signin())
                    .build(k),
            )
    };

    card = card.child(actions);

    col()
        .key("signin-screen")
        .w_full()
        .h_full()
        .fill(c.bg)
        .child(top_bar)
        .child(col().grow(1.0).w_full().center().child(card))
}

fn drag_bar(c: &NakoColors, height: f32, leading_inset: f32) -> El {
    let mut bar = row()
        .key("auth-titlebar")
        .w_full()
        .h(height)
        .px(10.0)
        .center_y()
        .window_drag();
    if leading_inset > 0.0 {
        bar = bar.child(el().w(leading_inset));
    }
    bar = bar.child(el().grow(1.0));
    if let Some(controls) = window_controls(c, needs_custom_window_controls()) {
        bar = bar.child(controls);
    }
    bar
}
