use super::section_card;
use crate::backend::BackendCmd;
use crate::icons;
use crate::model::format_uptime;
use crate::state::AppState;
use crate::theme::NakoColors;
use rune::{El, TextEdit, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit,
    Switch, TextInput,
};
use std::collections::HashMap;

pub fn providers_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    if s.settings.providers_unavailable {
        return section_card(
            "Providers",
            k,
            c,
            text("Provider management is unavailable on this server.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    }
    let Some(ref list) = s.settings.providers else {
        return section_card(
            "Providers",
            k,
            c,
            text("Loading providers...")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    };

    let mut body = col().w_full().gap(10.0);
    for prov in list {
        let editing = s.settings.provider_key_slug.as_deref() == Some(prov.slug.as_str());
        let slug_edit = prov.slug.clone();
        let slug_rem = prov.slug.clone();

        let mut card = col()
            .w_full()
            .gap(8.0)
            .padding(12.0)
            .radius(10.0)
            .fill(c.secondary)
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
                                    .gap(8.0)
                                    .child(text(&prov.label).font(k.ty.ui_medium).color(c.fg))
                                    .child(
                                        Badge::new(if prov.connected {
                                            "connected"
                                        } else {
                                            "not connected"
                                        })
                                        .variant(if prov.connected {
                                            BadgeVariant::Success
                                        } else {
                                            BadgeVariant::Subtle
                                        })
                                        .build(k),
                                    ),
                            )
                            .child(
                                text(&prov.description)
                                    .font(k.ty.small)
                                    .color(c.muted_fg)
                                    .wrap(),
                            ),
                    )
                    .child(if prov.kind == "key" {
                        Button::new(if prov.connected { "Replace key" } else { "Set key" })
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                s.settings.provider_key_slug = Some(slug_edit.clone());
                                s.settings.provider_key_input = TextEdit::default();
                            })
                            .build(k)
                    } else {
                        let url = format!("{}/#/settings/providers", s.origin_str());
                        Button::new("Manage login")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press_tx(move |_: &mut AppState, tx| {
                                let _ = tx.open_url(&url);
                            })
                            .build(k)
                    }),
            );

        if prov.kind == "key" && prov.connected && prov.source == "vault" {
            card = card.child(
                row().w_full().justify_end().child(
                    Button::new("Remove key")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.send_cmd(BackendCmd::RemoveProviderKey {
                                slug: slug_rem.clone(),
                            });
                        })
                        .build(k),
                ),
            );
        }

        if editing {
            let slug_save = prov.slug.clone();
            let slug_save_btn = prov.slug.clone();
            card = card.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .child(
                        el().grow(1.0).min_w(0.0).child(
                            TextInput::new(&s.settings.provider_key_input)
                                .width(None)
                                .placeholder(format!("Paste {}", prov.env_var))
                                .label(format!("API key for {}", prov.label))
                                .secure()
                                .on_edit(|s: &mut AppState| &mut s.settings.provider_key_input)
                                .on_submit(move |s: &mut AppState, _| {
                                    let val = s.settings.provider_key_input.text.trim().to_owned();
                                    if !val.is_empty() {
                                        s.settings.provider_key_slug = None;
                                        s.settings.provider_key_input = TextEdit::default();
                                        s.send_cmd(BackendCmd::SetProviderKey {
                                            slug: slug_save.clone(),
                                            value: val,
                                        });
                                    }
                                })
                                .build(k),
                        ),
                    )
                    .child(
                        Button::new("Save")
                            .variant(ButtonVariant::Submit)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                let val = s.settings.provider_key_input.text.trim().to_owned();
                                if !val.is_empty() {
                                    s.settings.provider_key_slug = None;
                                    s.settings.provider_key_input = TextEdit::default();
                                    s.send_cmd(BackendCmd::SetProviderKey {
                                        slug: slug_save_btn.clone(),
                                        value: val,
                                    });
                                }
                            })
                            .build(k),
                    )
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut AppState| s.settings.provider_key_slug = None)
                            .build(k),
                    ),
            );
        }

        if let Some(ref accounts) = prov.accounts
            && !accounts.is_empty()
        {
            for acct in accounts {
                let slug_a = prov.slug.clone();
                let aid = acct.id.clone();
                let mut arow = row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .px(8.0)
                    .py(6.0)
                    .radius(6.0)
                    .fill(c.card)
                    .child(
                        text(if acct.email.is_empty() {
                            &acct.label
                        } else {
                            &acct.email
                        })
                        .font(k.ty.small)
                        .color(c.fg)
                        .grow(1.0)
                        .truncate(),
                    );
                if !acct.plan.is_empty() {
                    arow = arow.child(
                        Badge::new(&acct.plan)
                            .variant(BadgeVariant::Subtle)
                            .build(k),
                    );
                }
                if acct.removable.unwrap_or(true) {
                    arow = arow.child(
                        Button::new("Remove")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                s.send_cmd(BackendCmd::RemoveProviderAccount {
                                    slug: slug_a.clone(),
                                    account: aid.clone(),
                                });
                            })
                            .build(k),
                    );
                }
                card = card.child(arow);
            }
        }

        body = body.child(card);
    }

    section_card("Providers", k, c, body)
}

pub fn secrets_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    if s.settings.secrets_unavailable {
        return section_card(
            "Secrets vault",
            k,
            c,
            text("Secrets vault is unavailable on this server.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    }

    let toolbar = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(
            el().grow(1.0).min_w(0.0).child(
                TextInput::new(&s.settings.secrets_filter)
                    .width(None)
                    .placeholder("Filter secrets...")
                    .label("Filter secrets")
                    .on_edit(|s: &mut AppState| &mut s.settings.secrets_filter)
                    .build(k),
            ),
        )
        .child(
            Button::new("Add secret")
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    s.settings.new_secret_open = true;
                    s.settings.new_secret_name = TextEdit::default();
                    s.settings.new_secret_note = TextEdit::default();
                    s.settings.new_secret_value = TextEdit::default();
                })
                .build(k),
        );

    let mut body = col().w_full().gap(10.0).child(toolbar);
    let Some(ref secrets) = s.settings.secrets else {
        return section_card(
            "Secrets vault",
            k,
            c,
            body.child(
                text("Loading secrets...")
                    .font(k.ty.text_small)
                    .color(c.muted_fg),
            ),
        );
    };

    let q = s.settings.secrets_filter.text.trim().to_ascii_lowercase();
    for sec in secrets.iter().filter(|sec| {
        q.is_empty()
            || sec.name.to_ascii_lowercase().contains(&q)
            || sec.note.to_ascii_lowercase().contains(&q)
    }) {
        let revealed = s.revealed_secrets.get(&sec.name);
        let replacing = s.settings.secret_replace_mode
            && s.settings.selected_secret.as_deref() == Some(sec.name.as_str());
        let n_rev = sec.name.clone();
        let n_copy = sec.name.clone();
        let n_rep = sec.name.clone();
        let n_del = sec.name.clone();

        let mut item = col()
            .w_full()
            .gap(6.0)
            .padding(10.0)
            .radius(8.0)
            .fill(c.secondary)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .child(icon(&icons::KEY, 13.0).color(c.primary))
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(1.0)
                            .child(text(&sec.name).font(k.ty.mono).color(c.fg).truncate())
                            .child(
                                text(if sec.note.is_empty() {
                                    sec.origin.as_str()
                                } else {
                                    sec.note.as_str()
                                })
                                .font(k.ty.small)
                                .color(c.muted_fg)
                                .truncate(),
                            ),
                    )
                    .child(
                        Button::new(if revealed.is_some() { "Hide" } else { "Reveal" })
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                if s.revealed_secrets.remove(&n_rev).is_none() {
                                    if s.demo_mode {
                                        s.revealed_secrets
                                            .insert(n_rev.clone(), "demo-secret-1234".into());
                                    } else {
                                        s.send_cmd(BackendCmd::RevealSecret {
                                            name: n_rev.clone(),
                                            copy: false,
                                        });
                                    }
                                }
                            })
                            .build(k),
                    )
                    .child(
                        IconButton::new(&icons::COPY)
                            .variant(IconButtonVariant::Ghost)
                            .label(format!("Copy {}", sec.name))
                            .on_press(move |s: &mut AppState| {
                                s.send_cmd(BackendCmd::RevealSecret {
                                    name: n_copy.clone(),
                                    copy: true,
                                });
                            })
                            .build(k),
                    )
                    .child(
                        Button::new("Replace")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                s.settings.selected_secret = Some(n_rep.clone());
                                s.settings.secret_replace_mode = true;
                                s.settings.secret_replace_input = TextEdit::default();
                            })
                            .build(k),
                    )
                    .child(
                        IconButton::new(&icons::TRASH)
                            .variant(IconButtonVariant::Ghost)
                            .label(format!("Delete {}", sec.name))
                            .on_press(move |s: &mut AppState| {
                                if let Some(ref mut list) = s.settings.secrets {
                                    list.retain(|x| x.name != n_del);
                                }
                                s.revealed_secrets.remove(&n_del);
                                if !s.demo_mode {
                                    s.send_cmd(BackendCmd::RemoveSecret {
                                        name: n_del.clone(),
                                    });
                                }
                            })
                            .build(k),
                    ),
            );

        if let Some(val) = revealed {
            item = item.child(
                el().w_full()
                    .px(8.0)
                    .py(6.0)
                    .radius(6.0)
                    .fill(c.card)
                    .child(text(val).font(k.ty.mono).color(c.fg).wrap().selectable(true)),
            );
        }

        if replacing {
            let n_save = sec.name.clone();
            let note_save = sec.note.clone();
            item = item.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .child(
                        el().grow(1.0).min_w(0.0).child(
                            TextInput::new(&s.settings.secret_replace_input)
                                .width(None)
                                .placeholder("New value")
                                .label(format!("Replace {}", sec.name))
                                .secure()
                                .on_edit(|s: &mut AppState| &mut s.settings.secret_replace_input)
                                .build(k),
                        ),
                    )
                    .child(
                        Button::new("Save")
                            .variant(ButtonVariant::Submit)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                let val = s.settings.secret_replace_input.text.clone();
                                if !val.is_empty() {
                                    s.settings.secret_replace_mode = false;
                                    s.settings.secret_replace_input = TextEdit::default();
                                    s.send_cmd(BackendCmd::SaveSecret {
                                        name: n_save.clone(),
                                        value: val,
                                        note: note_save.clone(),
                                    });
                                }
                            })
                            .build(k),
                    )
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut AppState| s.settings.secret_replace_mode = false)
                            .build(k),
                    ),
            );
        }

        body = body.child(item);
    }

    section_card("Secrets vault", k, c, body)
}

pub fn mcp_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    if s.settings.mcp_unavailable {
        return section_card(
            "MCP servers",
            k,
            c,
            text("MCP management is unavailable on this server.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    }

    let tabs = row()
        .w_full()
        .gap(6.0)
        .child(mcp_tab_btn(s, 0, "Installed", k))
        .child(mcp_tab_btn(s, 1, "Catalog", k))
        .child(mcp_tab_btn(s, 2, "Add custom", k));

    let content = match s.settings.mcp_tab {
        0 => mcp_installed(s, k, c),
        1 => mcp_catalog(s, k, c),
        _ => mcp_custom_form(s, k, c),
    };

    section_card(
        "MCP servers",
        k,
        c,
        col().w_full().gap(12.0).child(tabs).child(content),
    )
}

fn mcp_tab_btn(s: &AppState, idx: usize, label: &'static str, k: &Kit) -> El {
    Button::new(label)
        .variant(if s.settings.mcp_tab == idx {
            ButtonVariant::Submit
        } else {
            ButtonVariant::Neutral
        })
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut AppState| s.settings.mcp_tab = idx)
        .build(k)
}

fn mcp_installed(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let Some(ref mcp) = s.settings.mcp else {
        return text("Loading MCP servers...")
            .font(k.ty.text_small)
            .color(c.muted_fg);
    };
    if mcp.servers.is_empty() {
        return text("No MCP servers installed.")
            .font(k.ty.text_small)
            .color(c.muted_fg);
    }

    let mut list = col().w_full().gap(8.0);
    for srv in &mcp.servers {
        let name_toggle = srv.name.clone();
        let name_test = srv.name.clone();
        let name_rem = srv.name.clone();
        let testing = s.settings.mcp_testing.contains(&srv.name);
        let test_res = s.settings.mcp_tests.get(&srv.name);

        let mut card = col()
            .w_full()
            .gap(6.0)
            .padding(10.0)
            .radius(8.0)
            .fill(c.secondary)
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
                                    .child(text(&srv.name).font(k.ty.ui_medium).color(c.fg))
                                    .child(
                                        Badge::new(&srv.status)
                                            .variant(if srv.status == "connected" {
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
                                .color(c.muted_fg)
                                .truncate(),
                            ),
                    )
                    .child(
                        Button::new(if testing { "Testing..." } else { "Test" })
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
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
            card = card.child(text(&srv.error).font(k.ty.small).color(c.destructive).wrap());
        }

        if let Some(res) = test_res {
            if res.ok {
                let mut tools_col = col().w_full().gap(4.0).child(
                    text(format!("OK · {} tools available", res.tools.len()))
                        .font(k.ty.small)
                        .color(c.status_online),
                );
                let all_tool_names: Vec<String> = res.tools.iter().map(|t| t.name.clone()).collect();
                let currently_on: Vec<String> = res
                    .tools
                    .iter()
                    .filter(|t| t.on)
                    .map(|t| t.name.clone())
                    .collect();
                for tool in &res.tools {
                    let sname = srv.name.clone();
                    let tname = tool.name.clone();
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
                            .px(6.0)
                            .py(3.0)
                            .child(
                                text(&tool.name)
                                    .font(k.ty.mono)
                                    .color(c.fg)
                                    .grow(1.0)
                                    .truncate(),
                            )
                            .child(
                                Switch::new(tool.on)
                                    .label(format!("Toggle tool {}", tool.name))
                                    .hide_label()
                                    .on_toggle(move |s: &mut AppState| {
                                        if let Some(tr) = s.settings.mcp_tests.get_mut(&sname)
                                            && let Some(t) =
                                                tr.tools.iter_mut().find(|x| x.name == tname)
                                        {
                                            t.on = !t.on;
                                        }
                                        s.send_cmd(BackendCmd::SetMcpTools {
                                            name: sname.clone(),
                                            tools: all_t.clone(),
                                            on: next_on.clone(),
                                        });
                                    })
                                    .build(k),
                            ),
                    );
                }
                card = card.child(tools_col);
            } else {
                card = card.child(
                    text(&res.error)
                        .font(k.ty.small)
                        .color(c.destructive)
                        .wrap(),
                );
            }
        }

        list = list.child(card);
    }
    list
}

fn mcp_catalog(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut out = col().w_full().gap(8.0).child(
        TextInput::new(&s.settings.mcp_catalog_filter)
            .width(None)
            .placeholder("Filter catalog...")
            .label("Filter MCP catalog")
            .on_edit(|s: &mut AppState| &mut s.settings.mcp_catalog_filter)
            .build(k),
    );
    let q = s.settings.mcp_catalog_filter.text.trim().to_ascii_lowercase();
    for entry in s.settings.mcp_catalog.iter().filter(|e| {
        q.is_empty()
            || e.name.to_ascii_lowercase().contains(&q)
            || e.description.to_ascii_lowercase().contains(&q)
    }) {
        let name = entry.name.clone();
        out = out.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .padding(10.0)
                .radius(8.0)
                .fill(c.secondary)
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(&entry.name).font(k.ty.ui_medium).color(c.fg))
                        .child(
                            text(&entry.description)
                                .font(k.ty.small)
                                .color(c.muted_fg)
                                .wrap(),
                        ),
                )
                .child(if entry.installed {
                    Badge::new("installed")
                        .variant(BadgeVariant::Subtle)
                        .build(k)
                } else {
                    Button::new("Install")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.send_cmd(BackendCmd::InstallMcpCatalog {
                                name: name.clone(),
                                env: HashMap::new(),
                            });
                        })
                        .build(k)
                }),
        );
    }
    out
}

fn mcp_custom_form(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    col()
        .w_full()
        .gap(8.0)
        .child(
            TextInput::new(&s.settings.mcp_custom_name)
                .width(None)
                .placeholder("Server name")
                .label("MCP server name")
                .on_edit(|s: &mut AppState| &mut s.settings.mcp_custom_name)
                .build(k),
        )
        .child(
            TextInput::new(&s.settings.mcp_custom_url)
                .width(None)
                .placeholder("https://... (for HTTP MCP)")
                .label("MCP URL")
                .on_edit(|s: &mut AppState| &mut s.settings.mcp_custom_url)
                .build(k),
        )
        .child(
            TextInput::new(&s.settings.mcp_custom_cmd)
                .width(None)
                .placeholder("Command + args (for stdio MCP)")
                .label("MCP command")
                .on_edit(|s: &mut AppState| &mut s.settings.mcp_custom_cmd)
                .build(k),
        )
        .child(
            TextInput::new(&s.settings.mcp_custom_token)
                .width(None)
                .placeholder("Optional bearer token")
                .label("MCP token")
                .secure()
                .on_edit(|s: &mut AppState| &mut s.settings.mcp_custom_token)
                .build(k),
        )
        .child(
            row().w_full().justify_end().pt(4.0).child(
                Button::new("Add server")
                    .variant(ButtonVariant::Submit)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| {
                        let name = s.settings.mcp_custom_name.text.trim().to_owned();
                        if name.is_empty() {
                            s.banner_error = Some("Enter a server name.".to_owned());
                            return;
                        }
                        let url_raw = s.settings.mcp_custom_url.text.trim().to_owned();
                        let cmd_raw = s.settings.mcp_custom_cmd.text.trim().to_owned();
                        let tok_raw = s.settings.mcp_custom_token.text.trim().to_owned();
                        let mut parts = cmd_raw.split_whitespace();
                        let command = parts.next().map(str::to_owned);
                        let args: Vec<String> = parts.map(str::to_owned).collect();
                        s.settings.mcp_custom_name = TextEdit::default();
                        s.settings.mcp_custom_url = TextEdit::default();
                        s.settings.mcp_custom_cmd = TextEdit::default();
                        s.settings.mcp_custom_token = TextEdit::default();
                        s.settings.mcp_tab = 0;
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
        .child(
            text("Provide either an HTTP URL or a stdio command.")
                .font(k.ty.small)
                .color(c.muted_fg),
        )
}

pub fn desktops_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut list = col().w_full().gap(8.0);
    if !s.settings.desktops_loaded && !s.demo_mode {
        list = list.child(
            text("Loading desktops...")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else if s.settings.desktops.is_empty() {
        list = list.child(
            text("No virtual desktops running.")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else {
        for d in &s.settings.desktops {
            let n_act = d.name.clone();
            let n_pin = d.name.clone();
            let is_running = d.state == "running";
            let pinned = d.pinned;
            let mut r = row()
                .w_full()
                .center_y()
                .gap(8.0)
                .padding(10.0)
                .radius(8.0)
                .fill(c.secondary)
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(
                            row()
                                .center_y()
                                .gap(6.0)
                                .child(text(&d.name).font(k.ty.ui_medium).color(c.fg))
                                .child(
                                    Badge::new(&d.state)
                                        .variant(if is_running {
                                            BadgeVariant::Success
                                        } else {
                                            BadgeVariant::Subtle
                                        })
                                        .build(k),
                                ),
                        )
                        .child(
                            text(
                                d.since
                                    .map(|ts| format!("up {}", format_uptime(ts)))
                                    .unwrap_or_else(|| "stopped".to_owned()),
                            )
                            .font(k.ty.small)
                            .color(c.muted_fg),
                        ),
                );
            if !d.viewer.is_empty() && is_running {
                let viewer_url = format!("{}{}", s.origin_str(), d.viewer);
                r = r.child(
                    Button::new("View")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |_: &mut AppState, tx| {
                            let _ = tx.open_url(&viewer_url);
                        })
                        .build(k),
                );
            }
            r = r
                .child(
                    Button::new(if pinned { "Unpin" } else { "Pin" })
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.send_cmd(BackendCmd::DesktopAction {
                                name: n_pin.clone(),
                                action: if pinned { "unpin" } else { "pin" }.to_owned(),
                            });
                        })
                        .build(k),
                )
                .child(
                    Button::new(if is_running { "Stop" } else { "Start" })
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.send_cmd(BackendCmd::DesktopAction {
                                name: n_act.clone(),
                                action: if is_running { "stop" } else { "open" }.to_owned(),
                            });
                        })
                        .build(k),
                );
            list = list.child(r);
        }
    }
    section_card("Virtual desktops", k, c, list)
}

pub fn environments_page(s: &AppState, k: &Kit, c: &NakoColors) -> El {
    let mut body = col().w_full().gap(10.0);
    if !s.settings.environments_loaded && !s.demo_mode {
        body = body.child(
            text("Loading environments...")
                .font(k.ty.text_small)
                .color(c.muted_fg),
        );
    } else if let Some(ref data) = s.settings.environments {
        if data.environments.is_empty() {
            body = body.child(
                text("No active environments.")
                    .font(k.ty.text_small)
                    .color(c.muted_fg),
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
                            .on_press_tx(move |_: &mut AppState, tx| {
                                let _ = tx.open_url(&u);
                            })
                            .build(k),
                    );
                }
                let mut r = row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .padding(10.0)
                    .radius(8.0)
                    .fill(c.secondary)
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(2.0)
                            .child(
                                row()
                                    .center_y()
                                    .gap(6.0)
                                    .child(text(&env.name).font(k.ty.ui_medium).color(c.fg))
                                    .child(
                                        Badge::new(&env.status)
                                            .variant(BadgeVariant::Subtle)
                                            .build(k),
                                    ),
                            )
                            .child(
                                text(env.detail.as_deref().unwrap_or(""))
                                    .font(k.ty.small)
                                    .color(c.muted_fg)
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
                .color(c.muted_fg),
        );
    }

    section_card("Environments", k, c, body)
}
