use super::{action_button, action_error, inline_error};
use crate::backend::{BackendCmd, Setting};
use crate::contracts::ProviderKind;
use crate::icons;
use crate::model::{McpStatus, format_datetime};
use crate::state::{AppState, Feedback};
use crate::ui::skeleton;
use nako_rune_ui::TextInput;
use rune::{El, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit,
    SegmentedControl, Switch,
};
use std::collections::HashMap;

/// Settings > Providers: flat list with real ProviderMark SVGs; clicking a row opens ProviderDetail dialog.
pub fn providers_page(s: &AppState, k: &Kit) -> El {
    if s.settings.providers_unavailable {
        return text("Unavailable on this portal.")
            .font(k.ty.text_small)
            .color(k.c.text_muted);
    }

    let header = row()
        .w_full()
        .center_y()
        .justify_between()
        .pb(4.0)
        .child(
            text("Connected providers")
                .font(k.ty.small)
                .color(k.c.text_muted),
        )
        .child(
            Button::new("Add")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .leading(icon(&icons::PLUS, 13.0).color(k.c.icon_base))
                .on_press(|s: &mut AppState| s.open_add_provider())
                .build(k)
                .key("providers-add-btn"),
        );

    let Some(ref list) = s.settings.providers else {
        return col()
            .w_full()
            .gap(8.0)
            .child(header)
            .child(skeleton::list_rows(4, true, k));
    };

    let connected: Vec<_> = list
        .iter()
        .filter(|p| p.connected || p.accounts.as_ref().is_some_and(|a| !a.is_empty()))
        .collect();

    let mut body = col().w_full().gap(2.0).child(header);
    if connected.is_empty() {
        body = body.child(
            text("Nothing set up yet.")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .py(8.0),
        );
    } else {
        for prov in connected {
            let slug = prov.slug.clone();
            let subtitle = if prov.kind == ProviderKind::Custom {
                "OpenAI-compatible"
            } else if prov.slug == "antigravity" {
                prov.accounts
                    .as_ref()
                    .and_then(|accounts| accounts.first())
                    .map(|account| account.email.as_str())
                    .filter(|email| !email.is_empty())
                    .unwrap_or("signed in")
            } else if prov.kind == ProviderKind::Key {
                "API key"
            } else if prov
                .accounts
                .as_ref()
                .is_some_and(|a| a.iter().any(|x| !x.signed_in))
            {
                "needs sign-in"
            } else {
                "signed in"
            };

            let mut item = row()
                .key(format!("prov-row-{}", prov.slug))
                .role("button")
                .label(&prov.label)
                .focusable(true)
                .w_full()
                .center_y()
                .gap(12.0)
                .px(6.0)
                .py(9.0)
                .radius(6.0)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| {
                    if slug.starts_with("custom-") {
                        s.open_custom_provider(Some(slug.clone()));
                    } else {
                        s.open_provider_detail(slug.clone());
                    }
                });

            if let Some(mark) = icons::provider_mark(s, &prov.slug, 18.0, k) {
                item = item.child(mark);
            } else {
                item = item.child(icon(&icons::PLUG, 16.0).color(k.c.icon_muted));
            }

            item = item
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(1.0)
                        .child(text(&prov.label).font(k.ty.ui).color(k.c.text_base).truncate())
                        .child(
                            text(subtitle)
                                .font(k.ty.small)
                                .color(k.c.text_muted)
                                .truncate(),
                        ),
                )
                .child(icon(&icons::CHEVRON_RIGHT, 15.0).color(k.c.icon_muted));

            body = body.child(item);
        }
    }

    body
}

/// Settings > Secrets: flat searchable list; clicking a row opens SecretDetail dialog.
pub fn secrets_page(s: &AppState, k: &Kit) -> El {
    if s.settings.secrets_unavailable {
        return text("Unavailable on this portal.")
            .font(k.ty.text_small)
            .color(k.c.text_muted);
    }

    let toolbar = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .pb(4.0)
        .child(
            el().grow(1.0).min_w(0.0).child(
                TextInput::new("settings-secrets-filter", &s.settings.secrets_filter)
                    .width(None)
                    .placeholder("Search secrets")
                    .label("Search secrets")
                    .on_edit(|s: &mut AppState| &mut s.settings.secrets_filter)
                    .build(k),
            ),
        )
        .child(
            el().key("secrets-add-btn")
                .role("button")
                .label("Add secret")
                .focusable(true)
                .size(34.0, 34.0)
                .radius(17.0)
                .center()
                .fill(k.c.bg_accent)
                .hover_fill(k.c.bg_accent.alpha(0.88))
                .on_press(|s: &mut AppState| {
                    let typed = s.settings.secrets_filter.text.trim().to_owned();
                    let initial = typed
                        .chars()
                        .map(|ch| {
                            if ch.is_ascii_alphanumeric() || ch == '_' {
                                ch.to_ascii_uppercase()
                            } else {
                                '_'
                            }
                        })
                        .collect::<String>();
                    s.open_new_secret(initial);
                })
                .child(icon(&icons::PLUS, 16.0).color(k.c.submit_icon)),
        );

    let mut body = col().w_full().gap(4.0).child(toolbar);
    let Some(ref secrets) = s.settings.secrets else {
        return body.child(skeleton::list_rows(5, true, k));
    };

    let q = s
        .settings
        .secrets_filter
        .text
        .trim()
        .to_ascii_lowercase()
        .replace('_', " ");

    let shown: Vec<_> = secrets
        .iter()
        .filter(|sec| {
            q.is_empty()
                || sec
                    .name
                    .to_ascii_lowercase()
                    .replace('_', " ")
                    .contains(&q)
                || sec.note.to_ascii_lowercase().contains(&q)
        })
        .collect();

    if shown.is_empty() {
        body = body.child(
            text(if q.is_empty() {
                "No secrets yet.".to_owned()
            } else {
                format!("No secrets match \"{}\".", s.settings.secrets_filter.text.trim())
            })
            .font(k.ty.text_small)
            .color(k.c.text_muted)
            .py(12.0),
        );
    } else {
        for sec in shown {
            let name_open = sec.name.clone();
            let mut left = col()
                .grow(1.0)
                .min_w(0.0)
                .gap(1.0)
                .child(text(&sec.name).font(k.ty.mono).color(k.c.text_base).truncate());
            if !sec.note.is_empty() {
                left = left.child(
                    text(&sec.note)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .truncate(),
                );
            }

            body = body.child(
                row()
                    .key(format!("sec-row-{}", sec.name))
                    .role("button")
                    .label(&sec.name)
                    .focusable(true)
                    .w_full()
                    .center_y()
                    .gap(12.0)
                    .px(6.0)
                    .py(8.0)
                    .radius(6.0)
                    .hover_fill(k.c.hover)
                    .on_press(move |s: &mut AppState| s.open_secret_detail(name_open.clone()))
                    .child(left)
                    .child(
                        text(format_datetime(sec.updated_at))
                            .font(k.ty.small)
                            .color(k.c.text_faint),
                    )
                    .child(icon(&icons::CHEVRON_RIGHT, 15.0).color(k.c.icon_muted)),
            );
        }
    }

    body
}

pub fn mcp_page(s: &AppState, k: &Kit) -> El {
    if s.settings.mcp_unavailable {
        return text("Unavailable on this portal.")
            .font(k.ty.text_small)
            .color(k.c.text_muted);
    }

    let tabs = SegmentedControl::new(
        &["Installed", "Catalog", "Add custom"],
        Some(s.settings.mcp_tab.min(2)),
    )
    .as_tabs()
    .fit()
    .on_pick(|s: &mut AppState, idx, _| s.settings.mcp_tab = idx)
    .build(k);

    let content = match s.settings.mcp_tab {
        0 => mcp_installed(s, k),
        1 => mcp_catalog(s, k),
        _ => mcp_custom_form(s, k),
    };

    col().w_full().gap(12.0).child(tabs).child(content)
}

fn mcp_installed(s: &AppState, k: &Kit) -> El {
    let Some(ref mcp) = s.settings.mcp else {
        return skeleton::list_rows(4, true, k);
    };
    if mcp.servers.is_empty() {
        return text("No MCP servers installed.")
            .font(k.ty.text_small)
            .color(k.c.text_muted);
    }

    let mut list = col().w_full().gap(2.0);
    for srv in &mcp.servers {
        let name_toggle = srv.name.clone();
        let name_test = srv.name.clone();
        let name_rem = srv.name.clone();
        let testing = s.settings.mcp_testing.contains(&srv.name);
        let test_res = s.settings.mcp_tests.get(&srv.name);
        let pending = s.settings.feedback.iter().any(|(key, f)| {
            matches!(key, Setting::McpTool(name, _) if name == &srv.name) && matches!(f, Feedback::Pending)
        });

        let mut item = col()
            .w_full()
            .gap(6.0)
            .py(10.0)
            .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(2.0)
                            .child(
                                row()
                                    .center_y()
                                    .gap(6.0)
                                    .child(text(&srv.name).font(k.ty.ui_medium).color(k.c.text_base))
                                    .child(
                                        Badge::new(srv.status.as_str())
                                            .variant(if srv.status == McpStatus::Connected {
                                                BadgeVariant::Success
                                            } else {
                                                BadgeVariant::Subtle
                                            })
                                            .build(k),
                                    ),
                            )
                            .child(
                                text(if !srv.url.is_empty() {
                                    srv.url.as_str()
                                } else {
                                    srv.command.as_str()
                                })
                                .font(k.ty.mono)
                                .color(k.c.text_muted)
                                .truncate(),
                            ),
                    )
                    .child(
                        Button::new(if testing { "Testing..." } else { "Test" })
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .disabled(testing || pending)
                            .on_press(move |s: &mut AppState| {
                                s.settings.mcp_testing.insert(name_test.clone());
                                s.send_cmd(BackendCmd::TestMcp {
                                    name: name_test.clone(),
                                });
                            })
                            .build(k),
                    )
                    .child(
                        Switch::new(srv.enabled)
                            .label(format!("Enable {}", srv.name))
                            .hide_label()
                            .on_toggle({
                                let next = !srv.enabled;
                                move |s: &mut AppState| {
                                    s.send_cmd(BackendCmd::SetMcpEnabled {
                                        name: name_toggle.clone(),
                                        enabled: next,
                                    });
                                }
                            })
                            .build(k),
                    )
                    .child(
                        IconButton::new(&icons::TRASH)
                            .variant(IconButtonVariant::Ghost)
                            .label(format!("Remove {}", srv.name))
                            .on_press(move |s: &mut AppState| {
                                s.send_cmd(BackendCmd::RemoveMcp {
                                    name: name_rem.clone(),
                                });
                            })
                            .build(k),
                    ),
            );

        if !srv.error.is_empty() {
            item = item.child(inline_error(&srv.error, k));
        }

        if let Some(res) = test_res {
            if res.ok {
                let mut tools_col = col().w_full().gap(4.0).pl(8.0).child(
                    text(format!("OK · {} tools available", res.tools.len()))
                        .font(k.ty.small)
                        .color(k.c.success.fg),
                );
                let all_tool_names: Vec<String> =
                    res.tools.iter().map(|t| t.name.clone()).collect();
                let currently_on: Vec<String> = res
                    .tools
                    .iter()
                    .filter(|t| t.on)
                    .map(|t| t.name.clone())
                    .collect();
                for tool in &res.tools {
                    let sname = srv.name.clone();
                    let tname = tool.name.clone();
                    let key = Setting::McpTool(sname.clone(), tname.clone());
                    let feedback = s.settings.feedback.get(&key);
                    let all_t = all_tool_names.clone();
                    let mut next_on = currently_on.clone();
                    if tool.on {
                        next_on.retain(|x| x != &tname);
                    } else {
                        next_on.push(tname.clone());
                    }
                    tools_col = tools_col.child(
                        row()
                            .w_full()
                            .center_y()
                            .gap(8.0)
                            .py(3.0)
                            .child(
                                text(&tool.name)
                                    .font(k.ty.mono)
                                    .color(k.c.text_base)
                                    .grow(1.0)
                                    .truncate(),
                            )
                            .children(matches!(feedback, Some(Feedback::Done(_))).then(|| {
                                icon(&icons::CHECK, 16.0).color(k.c.success.icon)
                            }))
                            .child(
                                Switch::new(tool.on)
                                    .disabled(testing || pending)
                                    .label(format!("Toggle tool {}", tool.name))
                                    .hide_label()
                                    .on_toggle(move |s: &mut AppState| {
                                        if let Some(tr) = s.settings.mcp_tests.get_mut(&sname)
                                            && let Some(t) =
                                                tr.tools.iter_mut().find(|x| x.name == tname)
                                        {
                                            t.on = !t.on;
                                        }
                                        s.settings.feedback.insert(key.clone(), Feedback::Pending);
                                        s.send_cmd(BackendCmd::SetMcpTools {
                                            tool: tname.clone(),
                                            name: sname.clone(),
                                            tools: all_t.clone(),
                                            on: next_on.clone(),
                                        });
                                    })
                                    .build(k),
                            ),
                    ).children(action_error(feedback, k));
                }
                item = item.child(tools_col);
            } else {
                item = item.child(inline_error(&res.error, k));
            }
        }

        list = list.child(item);
    }
    list
}

fn mcp_catalog(s: &AppState, k: &Kit) -> El {
    let mut out = col().w_full().gap(6.0).child(
        TextInput::new("settings-mcp-catalog-filter", &s.settings.mcp_catalog_filter)
            .width(None)
            .placeholder("Filter catalog...")
            .label("Filter MCP catalog")
            .on_edit(|s: &mut AppState| &mut s.settings.mcp_catalog_filter)
            .build(k),
    );
    let q = s
        .settings
        .mcp_catalog_filter
        .text
        .trim()
        .to_ascii_lowercase();
    for entry in s.settings.mcp_catalog.iter().filter(|e| {
        q.is_empty()
            || e.name.to_ascii_lowercase().contains(&q)
            || e.description.to_ascii_lowercase().contains(&q)
    }) {
        let name = entry.name.clone();
        let key = Setting::Install(name.clone());
        let feedback = s.settings.feedback.get(&key);
        out = out.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .py(10.0)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(&entry.name).font(k.ty.ui_medium).color(k.c.text_base))
                        .child(
                            text(&entry.description)
                                .font(k.ty.small)
                                .color(k.c.text_muted)
                                .wrap(),
                        ),
                )
                .child(if entry.installed && !matches!(feedback, Some(Feedback::Done(_))) {
                    Badge::new("installed")
                        .variant(BadgeVariant::Subtle)
                        .build(k)
                } else {
                    action_button("Install", ButtonVariant::Submit, feedback, k)
                        .on_press(move |s: &mut AppState| {
                            s.settings.feedback.insert(key.clone(), Feedback::Pending);
                            s.send_cmd(BackendCmd::InstallMcpCatalog {
                                name: name.clone(),
                                env: HashMap::new(),
                            });
                        })
                        .build(k)
                }),
        ).children(action_error(feedback, k));
    }
    out
}

fn mcp_custom_form(s: &AppState, k: &Kit) -> El {
    let feedback = s.settings.feedback.get(&Setting::AddServer);
    let pending = matches!(feedback, Some(Feedback::Pending | Feedback::Done(_)));
    col()
        .w_full()
        .gap(8.0)
        .child(
            TextInput::new("settings-mcp-custom-name", &s.settings.mcp_custom_name)
                .width(None)
                .placeholder("Server name")
                .label("MCP server name")
                .read_only(pending)
                .on_edit(|s: &mut AppState| &mut s.settings.mcp_custom_name)
                .build(k),
        )
        .child(
            TextInput::new("settings-mcp-custom-url", &s.settings.mcp_custom_url)
                .width(None)
                .placeholder("https://... (for HTTP MCP)")
                .label("MCP URL")
                .read_only(pending)
                .on_edit(|s: &mut AppState| &mut s.settings.mcp_custom_url)
                .build(k),
        )
        .child(
            TextInput::new("settings-mcp-custom-cmd", &s.settings.mcp_custom_cmd)
                .width(None)
                .placeholder("Command + args (for stdio MCP)")
                .label("MCP command")
                .read_only(pending)
                .on_edit(|s: &mut AppState| &mut s.settings.mcp_custom_cmd)
                .build(k),
        )
        .child(
            TextInput::new("settings-mcp-custom-token", &s.settings.mcp_custom_token)
                .width(None)
                .placeholder("Optional bearer token")
                .label("MCP token")
                .secure()
                .read_only(pending)
                .on_edit(|s: &mut AppState| &mut s.settings.mcp_custom_token)
                .build(k),
        )
        .child(
            row().w_full().justify_end().pt(4.0).child(
                action_button("Add server", ButtonVariant::Submit, feedback, k)
                    .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                        let name = s.settings.mcp_custom_name.text.trim().to_owned();
                        if name.is_empty() {
                            s.setting_result(Setting::AddServer, Err("Enter a server name.".to_owned()), tx);
                            return;
                        }
                        let url_raw = s.settings.mcp_custom_url.text.trim().to_owned();
                        let cmd_raw = s.settings.mcp_custom_cmd.text.trim().to_owned();
                        let tok_raw = s.settings.mcp_custom_token.text.trim().to_owned();
                        let mut parts = cmd_raw.split_whitespace();
                        let command = parts.next().map(str::to_owned);
                        let args: Vec<String> = parts.map(str::to_owned).collect();
                        s.settings.feedback.insert(Setting::AddServer, Feedback::Pending);
                        s.send_cmd(BackendCmd::AddCustomMcp {
                            name,
                            url: (!url_raw.is_empty()).then_some(url_raw),
                            command,
                            args,
                            token: (!tok_raw.is_empty()).then_some(tok_raw),
                        });
                    })
                    .build(k),
            ),
        )
        .children(action_error(feedback, k))
        .child(
            text("Provide either an HTTP URL or a stdio command.")
                .font(k.ty.small)
                .color(k.c.text_muted),
        )
}

pub fn environments_page(s: &AppState, k: &Kit) -> El {
    let mut body = col().w_full().gap(2.0);
    if !s.settings.environments_loaded && !s.demo_mode {
        body = body.child(skeleton::list_rows(3, true, k));
    } else if let Some(ref data) = s.settings.environments {
        if data.environments.is_empty() {
            body = body.child(
                text("No active environments.")
                    .font(k.ty.text_small)
                    .color(k.c.text_muted),
            );
        } else {
            for env in &data.environments {
                let mut links = row().flex_wrap().gap(6.0);
                for l in &env.links {
                    let u = l.url.clone();
                    links = links.child(
                        Button::new(&l.label)
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
                                let _ = tx.open_url(&u);
                            })
                            .build(k),
                    );
                }
                let mut r = row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .py(10.0)
                    .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(2.0)
                            .child(
                                row()
                                    .center_y()
                                    .gap(6.0)
                                    .child(text(&env.name).font(k.ty.ui_medium).color(k.c.text_base))
                                    .child(
                                        Badge::new(env.status.as_str())
                                            .variant(BadgeVariant::Subtle)
                                            .build(k),
                                    ),
                            )
                            .child(
                                text(env.detail.as_deref().unwrap_or(""))
                                    .font(k.ty.small)
                                    .color(k.c.text_muted)
                                    .truncate(),
                            )
                            .child(links),
                    );
                if data.can_stop {
                    let ename = env.name.clone();
                    r = r.child(
                        Button::new("Stop")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                s.send_cmd(BackendCmd::StopEnvironment {
                                    name: ename.clone(),
                                });
                            })
                            .build(k),
                    );
                }
                body = body.child(r);
            }
        }
    } else {
        body = body.child(
            text("Environments are not configured on this server.")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
        );
    }

    body
}
