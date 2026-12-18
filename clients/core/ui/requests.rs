use crate::contracts::{OwnerRequest, RequestDecision};
use crate::icons;
use crate::model::format_datetime;
use crate::state::AppState;
use crate::ui::{composer, is_phone, page_header};
use rune::{Cx, Edge, El, ScrollSpec, TextEdit, Transition, Tx, col, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, scroll_bar,
};

pub fn view(s: &AppState, k: &Kit, cx: &mut Cx<AppState>, width: f32) -> El {
    let refresh = IconButton::new(&icons::REFRESH)
        .variant(IconButtonVariant::Ghost)
        .label("Refresh requests")
        .on_press(|s: &mut AppState| s.refresh_requests())
        .build(k);
    let top = page_header("requests-header", "Requests", s, k, cx, vec![refresh]);
    let phone = is_phone(cx);
    let pad = if phone { 18.0 } else { 32.0 };
    let list_width = width.min(780.0) - 2.0 * pad;
    let mut list = col()
        .w_full()
        .max_w(780.0)
        .px(pad)
        .pb(32.0 + cx.safe_area()[2].max(cx.keyboard_inset()));
    if let Some(error) = &s.requests.error {
        list = list.child(note(error, k).pt(16.0));
    }
    if let Some(items) = &s.requests.items {
        if s.requests.pending == 0 {
            list = list.child(note("No pending requests.", k).py(20.0));
        }
        for item in items.iter().filter(|i| i.decision.is_none() && !i.expired) {
            list = list.child(request(s, item, k, phone, list_width));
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
                list = list.child(request(s, item, k, phone, list_width));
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

fn request(s: &AppState, item: &OwnerRequest, k: &Kit, phone: bool, width: f32) -> El {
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
    let pending = item.decision.is_none() && !item.expired;
    let side = if phone { 34.0 } else { 30.0 };
    let gap = if phone { 14.0 } else { 18.0 };
    let mut content = col().min_w(0.0).gap(12.0);
    if pending {
        content = content
            .grow(1.0)
            .pt(((side - k.ty.body.line_height) / 2.0).max(0.0));
    }
    let show_ask =
        !expanded || item.expires.is_some() || s.requests.lines.as_ref().is_none_or(Vec::is_empty);
    if show_ask {
        let ask = text(&item.ask)
            .font(k.ty.body)
            .color(k.c.text_base)
            .w_full();
        let long = pending
            && (item.ask.contains(['\n', '\r'])
                || rune::text::measure(&item.ask, &[], k.ty.body, None).0 > width - side - gap);
        if long {
            let id = item.id.clone();
            let full = s.requests.full_asks.contains(&id);
            let more = Button::new(if full { "Show less" } else { "Show more" })
                .variant(ButtonVariant::Ghost)
                .control_size(if phone {
                    ControlSize::Large
                } else {
                    ControlSize::Small
                })
                .expanded(full)
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    tx.animated();
                    if !s.requests.full_asks.remove(&id) {
                        s.requests.full_asks.insert(id.clone());
                    }
                })
                .build(k)
                .px(0.0)
                .self_start();
            content = content.child(
                col()
                    .w_full()
                    .gap(4.0)
                    .child(if full { ask.wrap() } else { ask.max_lines(1) })
                    .child(more),
            );
        } else {
            content = content.child(ask.wrap());
        }
    }
    if expanded {
        match &s.requests.lines {
            None => content = content.child(note("Loading…", k)),
            Some(lines) if lines.is_empty() => {
                content = content.child(note("Thread unavailable.", k))
            }
            Some(lines) => {
                for line in lines {
                    content = content.child(text(line).font(k.ty.body).color(k.c.text_base).wrap());
                }
            }
        }
    }
    if pending {
        let id = item.id.clone();
        let open = s.requests.responding.contains(&id);
        let arrow = if open {
            &icons::CHEVRON_UP
        } else {
            &icons::CHEVRON_DOWN
        };
        let respond = IconButton::from_el(icon(arrow, 20.0).color(k.c.text_base))
            .variant(IconButtonVariant::Ghost)
            .side(side)
            .label(if open {
                "Close composer"
            } else {
                "Respond privately"
            })
            .expanded(open)
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                tx.animated();
                if !s.requests.responding.remove(&id) {
                    s.requests.responding.insert(id.clone());
                    tx.focus_when_shown(&format!("instruction-{id}-input"), false);
                }
            })
            .build(k)
            .key(format!("respond-{}", item.id))
            .radius(side / 2.0)
            .fill(k.c.layer_02);
        body = body.child(
            row()
                .w_full()
                .items_start()
                .gap(gap)
                .child(content)
                .child(respond),
        );
    } else {
        body = body.child(content.w_full());
    }
    if let Some(until) = item.expires {
        let verb = if item.expired { "Expired" } else { "Expires" };
        body = body.child(note(
            &format!(
                "{verb} {}. Verify and act manually.",
                format_datetime(until)
            ),
            k,
        ));
    }
    if let Some(decision) = item.decision {
        let label = match decision {
            RequestDecision::Accept => "Accepted",
            RequestDecision::Decline => "Declined",
            RequestDecision::Reply if item.delivery.as_deref() != Some("sent") => "Private chat",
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
    } else if pending && s.requests.responding.contains(&item.id) {
        body = body.child(instruction(s, &item.id, k).transition(Transition::reveal(Edge::Top)));
    }
    body
}

fn instruction(s: &AppState, id: &str, k: &Kit) -> El {
    let key = format!("instruction-{id}");
    let empty = TextEdit::default();
    let draft = s.requests.drafts.get(id).unwrap_or(&empty);
    let edit = id.to_owned();
    let send = id.to_owned();
    let submit = move |s: &mut AppState, _: &mut Tx| s.instruct_request(send.clone());
    let editor = composer::editor(
        format!("{key}-input"),
        draft,
        "Tell nako what to do",
        "Private instruction to Nako",
    )
    .on_edit(move |s| s.requests.drafts.entry(edit.clone()).or_default())
    .on_submit(submit.clone())
    .build(k);
    let button = composer::send_button(
        k,
        format!("{key}-send"),
        "Send to Nako privately",
        !s.requests.sending && !draft.text.trim().is_empty(),
        submit,
    );
    composer::pill(k, &key, editor, None, None, None, button)
}
