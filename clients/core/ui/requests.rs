use crate::contracts::{OwnerRequest, RequestDecision};
use crate::icons;
use crate::model::format_datetime;
use crate::state::AppState;
use crate::ui::{is_phone, page_header};
use nako_rune_ui::TextInput;
use rune::{Cx, El, ScrollSpec, TextEdit, Tx, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, scroll_bar,
};

pub fn view(s: &AppState, k: &Kit, cx: &mut Cx<AppState>) -> El {
    let refresh = IconButton::new(&icons::REFRESH)
        .variant(IconButtonVariant::Ghost)
        .label("Refresh requests")
        .on_press(|s: &mut AppState| s.refresh_requests())
        .build(k);
    let top = page_header("requests-header", "Requests", s, k, cx, vec![refresh]);
    let phone = is_phone(cx);
    let mut list = col()
        .w_full()
        .max_w(780.0)
        .px(if phone { 18.0 } else { 32.0 })
        .pb(32.0 + cx.safe_area()[2]);
    if let Some(error) = &s.requests.error {
        list = list.child(note(error, k).pt(16.0));
    }
    if let Some(items) = &s.requests.items {
        if s.requests.pending == 0 {
            list = list.child(note("No requests awaiting a response.", k).py(20.0));
        }
        for item in items.iter().filter(|i| i.decision.is_none() && !i.expired) {
            list = list.child(request(s, item, k, phone));
        }
        let mut history: Vec<_> = items
            .iter()
            .filter(|i| i.decision.is_some() || i.expired)
            .collect();
        let handled = |r: &OwnerRequest| r.answered.or(r.expires).unwrap_or(r.created);
        history.sort_by(|a, b| handled(b).total_cmp(&handled(a)));
        if !history.is_empty() {
            list = list.child(
                text("History")
                    .font(k.ty.body_medium)
                    .color(k.c.text_muted)
                    .pt(24.0),
            );
            for item in history {
                list = list.child(request(s, item, k, phone));
            }
        }
    } else if s.requests.error.is_none() {
        list = list.child(super::skeleton::list_rows(4, true, k).pt(12.0));
    }
    let viewport = col()
        .key("requests-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(list);
    col()
        .key("requests-view")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top)
        .child(
            scroll_bar(k, "requests-area", "requests-scroll", viewport)
                .grow(1.0)
                .min_h(0.0)
                .w_full(),
        )
}

fn note(value: &str, k: &Kit) -> El {
    text(value).font(k.ty.small).color(k.c.text_muted).wrap()
}

fn request(s: &AppState, item: &OwnerRequest, k: &Kit, phone: bool) -> El {
    let id = item.id.clone();
    let link = item.link.clone();
    let expanded = s.requests.expanded.as_ref() == Some(&id);
    let source = Button::new(if expanded {
        "Close thread"
    } else {
        "Open thread"
    })
    .variant(ButtonVariant::Ghost)
    .control_size(if phone {
        ControlSize::Large
    } else {
        ControlSize::Small
    })
    .on_press(move |s: &mut AppState, tx: &mut Tx| {
        if let Some(url) = &link {
            if let Err(error) = tx.open_url(url) {
                s.requests.error = Some(error.to_string());
            }
        } else {
            s.request_conversation(id.clone());
        }
    })
    .build(k);
    let header = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(3.0)
                .child(
                    text(&item.requester)
                        .font(k.ty.body_medium)
                        .color(k.c.text_base)
                        .wrap(),
                )
                .child(note(
                    &format!("{} · {}", item.place, format_datetime(item.created)),
                    k,
                )),
        )
        .child(source);
    let mut body = col()
        .key(format!("request-{}", item.id))
        .w_full()
        .gap(12.0)
        .py(20.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(header);
    let show_ask =
        !expanded || item.expires.is_some() || s.requests.lines.as_ref().is_none_or(Vec::is_empty);
    if show_ask {
        body = body.child(text(&item.ask).font(k.ty.body).color(k.c.text_base).wrap());
    }
    if expanded {
        match &s.requests.lines {
            None => body = body.child(note("Loading…", k)),
            Some(lines) if lines.is_empty() => body = body.child(note("Thread unavailable.", k)),
            Some(lines) => {
                for line in lines {
                    body = body.child(text(line).font(k.ty.body).color(k.c.text_base).wrap());
                }
            }
        }
    }
    if let Some(until) = item.expires {
        let verb = if item.expired { "Expired" } else { "Expires" };
        body = body.child(note(
            &format!(
                "{verb} {}. Verify and act manually. Accepting grants no permission.",
                format_datetime(until)
            ),
            k,
        ));
    }
    if let Some(decision) = item.decision {
        let label = match decision {
            RequestDecision::Accept => "Accepted",
            RequestDecision::Decline => "Declined",
            RequestDecision::Reply if item.delivery.as_deref() == Some("private") => "Private chat",
            RequestDecision::Reply => "Replied",
        };
        let delivery = match item.delivery.as_deref() {
            Some("sent" | "private") => "",
            Some("blocked") => " · Not delivered. Check the original thread.",
            Some("uncertain") => " · Delivery unconfirmed. Check the original thread.",
            _ => " · Sending…",
        };
        let when = item.answered.map(format_datetime).unwrap_or_default();
        body = body.child(note(&format!("{label} · {when}{delivery}"), k));
        if let Some(value) = &item.response {
            body = body.child(note(value, k));
        }
    } else if !item.expired {
        body = body.child(actions(
            s,
            item,
            k,
            if phone {
                ControlSize::Large
            } else {
                ControlSize::Regular
            },
        ));
    }
    body
}

fn actions(s: &AppState, item: &OwnerRequest, k: &Kit, size: ControlSize) -> El {
    let id = item.id.clone();
    let editing = s.requests.replying.as_ref() == Some(&id);
    let mut controls = col().w_full().gap(10.0);
    if editing {
        let submit = id.clone();
        controls = controls.child(
            TextInput::new("request-reply", &s.requests.draft)
                .label("New private chat")
                .placeholder("Message Nako privately")
                .width(None)
                .on_edit(|s: &mut AppState| &mut s.requests.draft)
                .on_submit(move |s: &mut AppState, _| {
                    s.answer_owner_request(submit.clone(), RequestDecision::Reply)
                })
                .build(k),
        );
    }
    let mut buttons = row().center_y().gap(8.0);
    for (decision, label, variant) in if editing {
        vec![(RequestDecision::Reply, "Start chat", ButtonVariant::Submit)]
    } else {
        vec![
            (RequestDecision::Accept, "Accept", ButtonVariant::Submit),
            (RequestDecision::Decline, "Decline", ButtonVariant::Neutral),
        ]
    } {
        let target = id.clone();
        buttons = buttons.child(
            Button::new(label)
                .variant(variant)
                .control_size(size)
                .disabled(
                    s.requests.sending || (editing && s.requests.draft.text.trim().is_empty()),
                )
                .on_press(move |s: &mut AppState| s.answer_owner_request(target.clone(), decision))
                .build(k),
        );
    }
    controls.child(
        buttons.child(
            Button::new(if editing { "Cancel" } else { "Reply privately" })
                .variant(ButtonVariant::Ghost)
                .control_size(size)
                .disabled(s.requests.sending)
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    s.requests.draft = TextEdit::default();
                    s.requests.replying = (!editing).then(|| id.clone());
                    if !editing {
                        tx.focus_when_shown("request-reply", false);
                    }
                })
                .build(k),
        ),
    )
}
