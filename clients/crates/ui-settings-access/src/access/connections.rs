use super::{note, submit, two_lines};
use nako_client_ui_common::settings_ui::{inline_error, setting_row};
use nako_client_state::access::{AccessDialog, AccessRequest};
use nako_client_backend_types::Setting;
use nako_client_contracts::{
    ChatPlatform, GoogleProduct, SelectService, WorkAccount, WorkStatus,
};
use nako_client_ui_common::icons;
use nako_client_state::{ActiveModal, ActivePopover, AppState, Feedback};
use nako_client_ui_common::skeleton;
use nako_rune_ui::TextInput;
use rune::{El, Icon, Span, col, el, icon, rich, row, text};
use rune_kit::{
    Button, ButtonVariant, Collapsible, ControlSize, IconButton, Kit, Menu, MenuItem, Placement,
    Switch,
};

static GITHUB: Icon = Icon::svg(
    "account-github",
    include_str!("../../../../assets/service-marks/github.svg"),
);
static GOOGLE: Icon = Icon::svg(
    "account-google",
    include_str!("../../../../assets/service-marks/google.svg"),
);
static SERVICE: Icon = Icon::svg(
    "account-service",
    include_str!("../../../../assets/service-marks/service.svg"),
);
pub(super) static SLACK: Icon = Icon::svg(
    "account-slack",
    include_str!("../../../../assets/service-marks/slack.svg"),
);

fn account_row(
    mark: &'static Icon,
    size: f32,
    title: &str,
    status: &str,
    action: El,
    k: &Kit,
) -> El {
    row()
        .w_full()
        .center_y()
        .min_h(52.0)
        .gap(10.0)
        .child(
            el().size(30.0, 30.0)
                .center()
                .child(icon(mark, size).color(k.c.text_base)),
        )
        .child(two_lines(title, status, k))
        .child(action)
}

fn open(s: &mut AppState, dialog: AccessDialog) {
    s.close_popovers();
    s.access.error = None;
    s.access.clear_inputs();
    s.modal = ActiveModal::Access(dialog);
}

fn title(account: &WorkAccount) -> &str {
    match account.service.as_str() {
        "github" => "GitHub",
        "google" => "Google",
        service => account.title.as_deref().unwrap_or(service),
    }
}

fn size(phone: bool) -> ControlSize {
    if phone {
        ControlSize::Regular
    } else {
        ControlSize::Small
    }
}

fn action(label: &str, s: &AppState, phone: bool) -> Button {
    Button::new(label)
        .control_size(size(phone))
        .disabled(s.access.busy)
}

fn google_action(label: &str, s: &AppState, account: &WorkAccount, phone: bool, k: &Kit) -> El {
    let dialog = AccessDialog::Google {
        products: account.products.clone().unwrap_or_else(|| {
            vec![
                GoogleProduct::Drive,
                GoogleProduct::Gmail,
                GoogleProduct::Calendar,
            ]
        }),
        expanded: false,
    };
    action(label, s, phone)
        .on_press(move |s: &mut AppState| open(s, dialog.clone()))
        .build(k)
}

fn service_action(
    s: &AppState,
    account: &WorkAccount,
    phone: bool,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let service = account.service.as_str();
    if account.status == WorkStatus::Connected {
        if matches!(
            s.settings.feedback.get(&Setting::Service(service.to_owned())),
            Some(Feedback::Done(_))
        ) {
            return row()
                .center_y()
                .gap(5.0)
                .child(icon(&icons::CHECK, 14.0).color(k.c.success.icon))
                .child(
                    text("Connected")
                        .font(k.ty.text_small)
                        .color(k.c.success.fg),
                );
        }
        return action("Disconnect", s, phone)
            .on_press({
                let dialog = AccessDialog::DisconnectService(service.to_owned(), title(account).to_owned());
                move |s: &mut AppState| open(s, dialog.clone())
            })
            .build(k);
    }
    let label = if account.status == WorkStatus::Reconnect {
        "Reconnect"
    } else {
        "Connect"
    };
    if service == "github" {
        return action(label, s, phone)
            .on_press(|s: &mut AppState| open(s, AccessDialog::Github))
            .build(k);
    }
    if service == "google" {
        return google_action(label, s, account, phone, k);
    }
    let name = service.to_owned();
    let connect = action(label, s, phone)
        .on_press(move |s: &mut AppState| {
            s.request_access(AccessRequest::StartService(SelectService {
                service: name.clone(),
                products: None,
            }))
        })
        .build(k);
    if account.app_sign_in != Some(true) {
        return connect;
    }
    let mut options = IconButton::new(&icons::CHEVRON_DOWN)
        .control_size(size(phone))
        .label(&format!("Other {} sign-in options", title(account)))
        .disabled(s.access.busy)
        .width(if phone { 38.0 } else { 32.0 });
    if let Some(metrics) = k.metrics.button {
        options = options.height(metrics.get(size(phone)).height);
    }
    let popover = ActivePopover::ServiceOptions(service.to_owned());
    let opened = s.popover == popover;
    let options = options
        .on_press(move |s: &mut AppState| s.popover = popover.clone())
        .build(k)
        .corners([0.0, 24.0, 24.0, 0.0]);
    let dialog = AccessDialog::Application(service.to_owned(), title(account).to_owned());
    let menu = Menu::new(&format!("{service}-sign-in"))
        .open(opened)
        .standard()
        .placement(Placement::BottomEnd)
        .on_close(AppState::close_popovers)
        .trigger(options)
        .item(
            MenuItem::new("Use app credentials")
                .icon(&icons::KEY_ROUND)
                .on_select(move |s: &mut AppState| open(s, dialog.clone())),
        )
        .build(k, layer);
    row()
        .center_y()
        .child(connect.corners([24.0, 0.0, 0.0, 24.0]))
        .child(menu)
}

pub fn connections(s: &AppState, k: &Kit, phone: bool, layer: &mut Vec<El>) -> El {
    let mut list = col().w_full().gap(2.0);
    let access = &s.access;
    if access.services.is_none() && access.service_error.is_none() {
        return skeleton::list_rows(3, true, k);
    }
    let services = access.services.as_deref().unwrap_or_default();
    for account in services {
        let (mark, size) = match account.service.as_str() {
            "github" => (&GITHUB, 24.0),
            "google" => (&GOOGLE, 26.0),
            _ => (&SERVICE, 30.0),
        };
        let status = match account.status {
            WorkStatus::Shared if account.service == "google" => "Not connected",
            WorkStatus::Shared => "Shared account",
            WorkStatus::Reconnect => "Reconnect required",
            WorkStatus::Connected if account.application == Some(true) => {
                "Application"
            }
            WorkStatus::Connected => account.label.as_deref().unwrap_or("Connected"),
        };
        list = list.child(account_row(
            mark,
            size,
            title(account),
            status,
            service_action(s, account, phone, k, layer),
            k,
        ));
        if account.service == "google" && account.status == WorkStatus::Connected {
            let scope = match (account.regular_chats, account.write) {
                (Some(true), Some(true)) => "Works in 1:1 Portal chats and linked Slack.",
                (Some(true), _) => "Read-only. Choose Change access and sign in again to let Nako edit.",
                _ => "Private Google chats only. Choose Change access and sign in again for Portal and linked Slack.",
            };
            list = list.child(note(scope, k).pl(40.0).pb(6.0)).child(
                row()
                    .w_full()
                    .flex_wrap()
                    .gap(8.0)
                    .pl(40.0)
                    .pb(8.0)
                    .child(
                        action("New private Google chat", s, phone)
                            .on_press(|s: &mut AppState| {
                                s.request_access(AccessRequest::NewGoogleChat)
                            })
                            .build(k),
                    )
                    .child(google_action("Change access", s, account, phone, k)),
            );
        }
    }
    if let Some(rows) = &access.connections {
        let id = s.me.as_ref().and_then(|me| me.account_id.as_ref());
        let linked = rows
            .iter()
            .find(|c| c.platform == ChatPlatform::Slack && Some(&c.account_id) == id)
            .map(|c| c.user_id.clone());
        let button = action(
            if linked.is_some() {
                "Unlink"
            } else {
                "Connect"
            },
            s,
            phone,
        );
        let status = linked.as_deref().unwrap_or("Not linked");
        let dialog = if linked.is_some() {
            AccessDialog::Connection {
                back: None,
                platform: ChatPlatform::Slack,
                linked_id: linked.clone(),
            }
        } else {
            AccessDialog::Slack
        };
        let button = button
            .on_press(move |s: &mut AppState| open(s, dialog.clone()))
            .build(k);
        list = list.child(account_row(&SLACK, 22.0, "Slack", status, button, k));
    } else if !access.connections_failed {
        list = list.child(skeleton::list_rows(1, true, k));
    } else {
        list = list.child(inline_error(
            "Couldn’t load Slack. Refresh to try again.",
            k,
        ));
    }
    if services
        .iter()
        .any(|a| a.service != "google" && a.status == WorkStatus::Shared)
    {
        list = list.child(
            note(
                "Once you replace a shared account, Nako won’t switch back to it.",
                k,
            )
            .max_w(490.0)
            .pt(14.0),
        );
    }
    list.children(access.service_error.as_deref().map(|e| inline_error(e, k)))
        .children(
            access
                .error
                .as_deref()
                .filter(|_| matches!(s.modal, ActiveModal::None))
                .map(|e| inline_error(e, k)),
        )
}

pub(super) fn google_form(products: &[GoogleProduct], expanded: bool, k: &Kit) -> El {
    let mut choices = col().w_full().gap(4.0);
    for (product, label) in [
        (GoogleProduct::Drive, "Drive"),
        (GoogleProduct::Gmail, "Gmail"),
        (GoogleProduct::Calendar, "Calendar"),
    ] {
        let toggle = Switch::new(products.contains(&product))
            .label(label)
            .hide_label()
            .on_toggle(move |s: &mut AppState| {
                if let ActiveModal::Access(AccessDialog::Google { products, .. }) = &mut s.modal {
                    if products.contains(&product) {
                        products.retain(|p| *p != product);
                    } else {
                        products.push(product);
                    }
                }
            })
            .build(k);
        choices = choices.child(setting_row(label, k, toggle));
    }
    let drive = products.contains(&GoogleProduct::Drive);
    let summary = if drive {
        "Works in 1:1 Portal chats and linked Slack DMs. Channel threads show Drive replies to all readers."
    } else {
        "Works in 1:1 Portal chats and linked Slack DMs."
    };
    let mut help = Collapsible::new("How it works", expanded)
        .key("google-how-it-works")
        .arrow_always()
        .arrow_start()
        .arrow_glyph(&icons::CHEVRON_RIGHT)
        .on_toggle(|s: &mut AppState| {
            if let ActiveModal::Access(AccessDialog::Google { expanded, .. }) = &mut s.modal {
                *expanded = !*expanded;
            }
        });
    if expanded {
        let mut details = col().w_full().gap(8.0)
            .child(note("Nako uses Google with shared work tools when you ask. Private Google chats have no work tools.", k));
        if drive {
            details = details.child(note("Ask in a Slack DM. In internal channels, @mention Nako for Drive files everyone there can access.", k));
        }
        details = details.child(note("Nako can create, change and delete Drive files and Calendar events when you ask. Gmail is read-only.", k));
        help = help.child(details
            .child(note("The model interprets requests and sees results. Host admins can read saved chats. No automatic sync or forwarding.", k))
            .child(note("Changing access or disconnecting makes existing private Google chats read-only. Past messages stay.", k)));
    }
    col()
        .w_full()
        .gap(8.0)
        .child(note(summary, k))
        .child(choices)
        .child(help.build(k))
}

pub(super) fn slack_form(s: &AppState, k: &Kit) -> El {
    let input = TextInput::new("connection-code", &s.access.link_code)
        .label("One-time code")
        .placeholder("One-time code")
        .secure()
        .autofill(rune::Autofill::OneTimeCode)
        .large()
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.access.link_code)
        .on_submit(|s: &mut AppState, _| submit(s))
        .build(k);
    let help = rich(
        "Send !link to Nako in a Slack DM. Paste the code here within 10 minutes. Don’t share it.",
        vec![Span::new(5, 10).color(k.c.text_base)],
    );
    col()
        .w_full()
        .gap(16.0)
        .child(help.font(k.ty.ui).color(k.c.text_muted).w_full().wrap())
        .child(input)
}

pub(super) fn github_form(s: &AppState, k: &Kit) -> El {
    const FINE_GRAINED: &str = "https://github.com/settings/personal-access-tokens/new?name=Nako&expires_in=90&contents=write&pull_requests=write&issues=write&actions=read&statuses=read";
    const CLASSIC: &str = "https://github.com/settings/tokens/new?description=Nako&scopes=repo";
    const GUIDE: &str = "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens";
    let link = |label: &str, url: &'static str, variant| {
        Button::new(label)
            .variant(variant)
            .trailing(icon(&icons::EXTERNAL, 14.0).color(k.c.icon_base))
            .on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
                let _ = tx.open_url(url);
            })
            .build(k)
    };
    let input = TextInput::new("github-token", &s.access.github_token)
        .label("GitHub personal access token")
        .placeholder("Paste github_pat_… or ghp_…")
        .secure()
        .large()
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.access.github_token)
        .on_submit(|s: &mut AppState, _| submit(s))
        .build(k);
    col()
        .w_full()
        .gap(14.0)
        .child(
            row()
                .w_full()
                .flex_wrap()
                .center_y()
                .gap(8.0)
                .child(link("Fine-grained", FINE_GRAINED, ButtonVariant::Outline))
                .child(link("Classic", CLASSIC, ButtonVariant::Outline))
                .child(link("Guide", GUIDE, ButtonVariant::Ghost)),
        )
        .child(
            note(
                "Choose repositories with a fine-grained token. A classic token with the repo scope can access all your private repositories.",
                k,
            )
            .font(k.ty.ui),
        )
        .child(input)
        .child(note("Fine-grained tokens may need approval. For classic tokens, use Configure SSO if required.", k))
}

pub(super) fn application_form(s: &AppState, title: &str, k: &Kit) -> El {
    let id = TextInput::new("service-client-id", &s.access.client_id)
        .label("Client ID")
        .large()
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.access.client_id)
        .on_submit(|_: &mut AppState, tx| tx.focus_when_shown("service-client-secret", false))
        .build(k);
    let secret = TextInput::new("service-client-secret", &s.access.client_secret)
        .label("Client secret")
        .secure()
        .large()
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.access.client_secret)
        .on_submit(|s: &mut AppState, _| submit(s))
        .build(k);
    let field = |label: &str, input: El| {
        col()
            .w_full()
            .gap(6.0)
            .child(text(label).font(k.ty.ui).color(k.c.text_base))
            .child(input)
    };
    col()
        .w_full()
        .gap(14.0)
        .child(field("Client ID", id))
        .child(field("Client secret", secret))
        .child(
            note(
                &format!("Nako will use this application’s {title} permissions, not your personal ones."),
                k,
            )
            .font(k.ty.ui),
        )
}
