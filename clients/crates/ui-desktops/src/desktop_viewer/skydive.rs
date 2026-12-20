use nako_client_contracts::{SkydiveActivity, SkydiveState};
use nako_client_ui_common::icons;
use nako_client_state::{
    AppState, Prompt, SkydiveControls, skydive_open, skydive_send, skydive_stop, skydive_voice,
};
use nako_client_ui_common::layout as sidebar;
use nako_rune_ui::TextInput;
use rune::{El, ScrollSpec, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit};

pub fn button(c: &SkydiveControls, k: &Kit, entry: Prompt) -> El {
        let live = c.call.is_some() || c.waiting
            || (c.open() && c.status.as_ref().is_some_and(|s| s.active));
        let mut button = Button::new(if c.call.is_some() {
            "Hang up"
        } else if live {
            if c.private_chat() { "Stop Nako" } else { "Stop Dive" }
        } else if c.open() {
            "Cancel"
        } else if entry == Prompt::PrivateChat {
            "Ask Nako"
        } else {
            "Dive"
        })
        .variant(ButtonVariant::Outline);
        button = if c.open() {
            button.on_press(skydive_stop)
        } else {
            button.on_press(move |s: &mut AppState, tx: &mut Tx| skydive_open(s, entry, tx))
        };
        if live {
            button = button.leading(icon(&icons::STOP_SQUARE, 12.).color(k.c.danger.fg));
        }
        button.build(k)
    }

pub fn composer(c: &SkydiveControls, k: &Kit, width: f32, private: bool) -> El {
        let status = c.status.as_ref().unwrap();
        let connecting = c.call.as_ref().is_some_and(|call| !call.ready);
        let mut options = row().gap(4.).center_y().w_full();
        if !c.private_chat() && (c.call.is_some() || !status.active) {
            let label = match &c.call {
                None => "Call",
                Some(call) if call.muted => "Unmute",
                Some(_) => "Mute",
            };
            options = options.child(
                Button::new(label)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .leading(icon(&icons::MIC, 14.).color(
                        if c.call.as_ref().is_some_and(|c| !c.muted) {
                            k.c.success.icon
                        } else {
                            k.c.icon_muted
                        },
                    ))
                    .disabled(
                        c.call.as_ref().is_some_and(|c| !c.started)
                            || (c.call.is_none() && c.waiting),
                    )
                    .on_press(skydive_voice)
                    .build(k),
            );
        }
        let takeover = c.takeover();
        let guided;
        let message = if let Some(error) = &c.error {
            error
        } else if takeover {
            if c.call.as_ref().is_some_and(|c| c.muted) {
                if status.message.is_empty() {
                    "Nako took over · Mic muted"
                } else {
                    guided = format!("Mic muted · {}", status.message);
                    &guided
                }
            } else if c.call.is_some() {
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
        } else if c.private_chat() && status.message.is_empty() {
            "Start a private chat with access to this computer."
        } else if connecting {
            "Connecting…"
        } else if c.call.as_ref().is_some_and(|c| c.muted) {
            if status.message.starts_with("Unmute") { &status.message } else { "Mic muted" }
        } else if c.call.is_some() {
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
            .disabled(connecting || c.waiting || c.input.text.trim().is_empty())
            .on_press(skydive_send)
            .build(k);
        let width = (width - 24.).clamp(1., 680.);
        let field = TextInput::new("skydive-prompt", &c.input)
            .width(Some(width))
            .height(44.)
            .label(if c.private_chat() || takeover { "Nako instruction" } else { "Dive instruction" })
            .placeholder(if takeover {
                "Message Nako (or type cancel)"
            } else if private {
                "Answer Nako"
            } else if c.private_chat() {
                "Ask Nako to do something"
            } else {
                "Tell Dive what to do"
            })
            .on_edit(|s: &mut AppState| &mut s.desktops.viewer.as_mut().unwrap().skydive.input)
            .on_submit(skydive_send)
            .read_only(c.waiting)
            .trailing(submit)
            .build(k);
        col()
            .w_full()
            .h(c.height(narrow))
            .center()
            .child(col().w(width).gap(6.).child(options).child(field))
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
