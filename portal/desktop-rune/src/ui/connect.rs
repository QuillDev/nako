use crate::icons;
use crate::state::AppState;
use crate::ui::{avatar_el, needs_custom_window_controls, window_controls};
use rune::{Cx, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner, TextInput, WindowTitlebar};

pub fn connect_screen(s: &AppState, k: &Kit, cx: &mut Cx<AppState>) -> El {
    let safe = cx.safe_area();
    let pad_b = safe[2].max(cx.keyboard_inset());
    let top_bar = auth_titlebar(k, cx);

    let mut form = col()
        .key("connect-form")
        .w_full()
        .max_w(360.0)
        .gap(16.0)
        .padding(24.0)
        .child(
            row()
                .center_y()
                .gap(10.0)
                .child(avatar_el(s, 32.0))
                .child(
                    col()
                        .gap(2.0)
                        .child(text("Nako Portal").font(k.ty.body_medium).color(k.c.text_base))
                        .child(
                            text("Connect to your portal server")
                                .font(k.ty.text_small)
                                .color(k.c.text_muted),
                        ),
                ),
        )
        .child(
            col()
                .gap(6.0)
                .child(
                    text("Server URL")
                        .font(k.ty.small_medium)
                        .color(k.c.text_muted),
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
        form = form.child(text(err).font(k.ty.text_small).color(k.c.danger.fg).wrap());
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
        .fill(k.c.bg_base)
        .child(top_bar)
        .child(
            col()
                .grow(1.0)
                .w_full()
                .pt(safe[0])
                .pr(safe[1])
                .pb(pad_b)
                .pl(safe[3])
                .center()
                .child(form),
        )
}

pub fn signin_screen(s: &AppState, k: &Kit, cx: &mut Cx<AppState>) -> El {
    let safe = cx.safe_area();
    let pad_b = safe[2].max(cx.keyboard_inset());
    let top_bar = auth_titlebar(k, cx);

    let mut form = col()
        .key("signin-card")
        .w_full()
        .max_w(380.0)
        .gap(16.0)
        .padding(24.0)
        .child(
            row()
                .center_y()
                .gap(10.0)
                .child(avatar_el(s, 32.0))
                .child(
                    col()
                        .gap(2.0)
                        .child(text("Sign in to Nako").font(k.ty.body_medium).color(k.c.text_base))
                        .child(text(s.origin_str()).font(k.ty.text_small).color(k.c.text_muted)),
                ),
        )
        .child(
            text(if cfg!(target_arch = "wasm32") {
                "Sign in to Nako Portal in this browser using your passkey, then return here and click Retry."
            } else {
                "Approve sign-in in your browser using your passkey. Your session will link back to this app automatically."
            })
            .font(k.ty.text_small)
            .color(k.c.text_muted)
            .wrap(),
        );

    if let Some(ref err) = s.auth_error {
        form = form.child(text(err).font(k.ty.text_small).color(k.c.danger.fg).wrap());
    }

    let actions = if cfg!(target_arch = "wasm32") {
        let sign_in_url = format!("{}/", s.origin_str());
        row()
            .center_y()
            .justify_between()
            .gap(8.0)
            .child(
                Button::new("Retry")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.retry_web_connect())
                    .build(k),
            )
            .child(
                Button::new("Open Portal sign-in")
                    .variant(ButtonVariant::Submit)
                    .leading(icon(&icons::EXTERNAL, 14.0).color(k.c.submit_icon))
                    .on_press_tx(move |_: &mut AppState, tx| {
                        let _ = tx.open_url(&sign_in_url);
                    })
                    .build(k),
            )
    } else if s.signing_in {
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
                            .color(k.c.text_muted),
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
                    .leading(icon(&icons::EXTERNAL, 14.0).color(k.c.submit_icon))
                    .on_press(|s: &mut AppState| s.start_browser_signin())
                    .build(k),
            )
    };

    form = form.child(actions);

    col()
        .key("signin-screen")
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top_bar)
        .child(
            col()
                .grow(1.0)
                .w_full()
                .pt(safe[0])
                .pr(safe[1])
                .pb(pad_b)
                .pl(safe[3])
                .center()
                .child(form),
        )
}

fn auth_titlebar(k: &Kit, cx: &Cx<AppState>) -> El {
    if cfg!(target_os = "android") {
        return col().key("auth-titlebar");
    }
    let insets = cx.chrome_insets();
    let mut bar = WindowTitlebar::from_insets(insets)
        .key("auth-titlebar")
        .height(insets.height.max(40.0))
        .fill(k.c.bg_base);
    if let Some(controls) = window_controls(k, needs_custom_window_controls()) {
        bar = bar.trailing(controls);
    }
    bar.build(k)
}
