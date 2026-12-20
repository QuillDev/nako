#![forbid(unsafe_code)]

#[cfg(not(target_arch = "wasm32"))]
mod auth;
#[path = "transport.rs"]
mod api;
mod access;
mod backend;
mod config;
#[allow(dead_code)]
mod contracts;
mod dictation;
mod icons;
mod links;
mod machines;
mod model;
mod skydive_audio;
mod state;
use nako_rune_ui::theme;
mod ui;
mod wire;
#[cfg(target_arch = "wasm32")]
#[path = "../web/src/auth.rs"]
mod web_auth;
#[cfg(target_arch = "wasm32")]
#[path = "../web/src/push.rs"]
mod web_push;
#[cfg(not(target_arch = "wasm32"))]
#[path = "../desktop/updater.rs"]
pub mod updater;
#[cfg(all(test, not(any(target_arch = "wasm32", target_os = "android"))))]
mod tests;

use crate::backend::BackendBridge;
use crate::state::{ActiveRoute, AppState, SettingsPage};
use rune::{AppHandle, AppSpec, TextEdit};
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
use crate::state::NAKO_AVATAR_PNG;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
use rune::{Titlebar, Tray, TrayEvent, TrayIcon, TrayItem, TraySpec};

static APP_VERSION: OnceLock<&'static str> = OnceLock::new();

pub fn set_app_version(version: &'static str) {
    let _ = APP_VERSION.set(version);
}

pub fn app_version() -> &'static str {
    APP_VERSION.get().copied().unwrap_or(env!("CARGO_PKG_VERSION"))
}

// Android can create a new Rune host without restarting the process.
static WAKE_SLOT: Mutex<Option<AppHandle<AppState>>> = Mutex::new(None);

fn app_handle() -> Option<AppHandle<AppState>> {
    WAKE_SLOT.lock().unwrap().clone()
}

#[cfg(target_arch = "wasm32")]
pub fn set_visible_bottom(bottom: Option<f32>) {
    if let Some(app) = app_handle() {
        app.update_if(move |s, _| {
            let changed = s.visible_bottom != bottom;
            s.visible_bottom = bottom;
            changed
        });
    }
}

fn init_state() -> AppState {
    let img_waker: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {
        if let Some(handle) = app_handle() {
            handle.wake();
        }
    });
    AppState::new(img_waker)
}

pub fn start_with_version(version: &'static str) {
    set_app_version(version);
    start();
}

pub fn start() {
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let _ = rune_notify::register(&rune_notify::Identity::new("bot.nako.desktop.rune", "Nako"));
    // The window, taskbar and Alt+Tab icon. macOS takes it from the app bundle instead.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let _ = rune::set_app_icon(&include_bytes!("../icons/icon.png")[..]);

    let spec = AppSpec::<AppState> {
        scenes: &[
            ("connect", |s| s.load_demo_connect()),
            ("chat", |s| s.load_demo_chat(false, false)),
            ("chat-light", |s| s.load_demo_chat(false, true)),
            ("streaming", |s| s.load_demo_chat(true, false)),
            ("dictation-recording", |s| s.load_demo_dictation_recording()),
            ("search", |s| {
                s.load_demo_chat(false, false);
                s.open_search();
                s.search_input = TextEdit::new("Rune");
                s.trigger_search();
            }),
            ("settings-general", |s| s.load_demo_settings(SettingsPage::General)),
            ("settings-models", |s| s.load_demo_settings(SettingsPage::Models)),
            ("settings-providers", |s| s.load_demo_settings(SettingsPage::Providers)),
            ("settings-secrets", |s| s.load_demo_settings(SettingsPage::Secrets)),
            ("settings-usage", |s| s.load_demo_settings(SettingsPage::Usage)),
            ("settings-logs", |s| s.load_demo_settings(SettingsPage::Logs)),
            ("settings-mcp", |s| s.load_demo_settings(SettingsPage::Mcp)),
            ("settings-modules", |s| s.load_demo_settings(SettingsPage::Modules)),
            ("module-settings", |s| {
                s.load_demo_settings(SettingsPage::Modules);
                s.open_module_settings("review".into(), false);
            }),
            ("desktops", |s| {
                s.load_demo_chat(false, false);
                s.route = ActiveRoute::Desktops;
            }),
            ("docs", |s| s.load_demo_docs()),
            ("lightbox", |s| s.load_demo_lightbox(false)),
            ("lightbox-gallery", |s| s.load_demo_lightbox(true)),
        ],
        poll: Some(|s, now, tx| {
            s.poll_machines(tx);
            s.poll_desktops(tx);
            s.poll_account_signin(now);
            s.poll_services(now);
            let feedback_changed = s.poll_feedback(now);
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            s.mount_html_thumbnails();
            let video_changed = s.poll_video(tx);
            #[cfg(target_os = "android")]
            let original_changed = s.poll_original();
            #[cfg(not(target_os = "android"))]
            let original_changed = false;
            let sidebar_changed = s.poll_sidebar(now, tx);
            s.finish_viewer_frame()
                || s.finish_desktop_frame()
                || s.finish_preview_decode(tx)
                || (s.lightbox.animating() && s.lightbox.poll(now, tx))
                || original_changed
                || sidebar_changed
                || video_changed
                || feedback_changed
        }),
        ..AppSpec::new("Nako", (1180.0, 780.0), init_state, ui::view)
    };

    // The serif face of the new-chat greeting.
    rune::text::add_font(&include_bytes!("../assets/fonts/InstrumentSerif-normal.ttf")[..]);
    rune::text::add_font(&include_bytes!("../assets/fonts/InstrumentSerif-italic.ttf")[..]);

    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let headless = std::env::args().any(|a| a == "--scene" || a == "--snap");
    #[cfg(target_os = "android")]
    let headless = false;

    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    if !headless {
        rune::fast_exit(updater::finish_pending_relaunch);
    }

    let app = nako_rune_ui::input_app(spec).on_key_capture(ui::handle_global_keys);
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let app = {
        let mut app = app
            .titlebar(Titlebar::new(46.0).controls(cfg!(target_os = "macos")))
            .keep_running()
            .on_placement(|s, placement, _| {
                s.record_window_placement(placement);
                false
            })
            .on_close(|s, _| s.save_session_state())
            .on_quit(|s, _| s.save_session_state());
        if !headless {
            if let Some(saved) = crate::config::AppConfig::load().window_placement
                && saved.has_valid_size()
            {
                app = app.window_placement(saved.into());
            }
            app = app.on_ready(|_| {
                static CLEANUP_ONCE: std::sync::Once = std::sync::Once::new();
                CLEANUP_ONCE.call_once(|| {
                    std::thread::spawn(updater::cleanup_old_binary);
                });
            });
        }
        app
    };

    #[cfg(target_os = "android")]
    let app = app.on_open_url(|s, url, tx| s.open_notification(url, tx));
    let app = app.on_visibility(|s, visible, _| {
        if visible {
            s.machines.refresh_at = 0.0;
            // Sharing monitors the connection itself. Forcing a reconnect would revoke it.
            if !s.machines.sharing && !s.machines.local_busy {
                s.relink();
            }
            s.load_services();
        } else {
            s.hide_desktops();
            s.hide_video();
            s.store_drafts();
        }
        #[cfg(target_os = "android")]
        s.set_on_screen(visible);
    });

    let handle = app.handle();
    *WAKE_SLOT.lock().unwrap() = Some(handle.clone());

    // Web: follow the address when it changes outside the app (back, forward, a pasted link).
    #[cfg(target_arch = "wasm32")]
    {
        let hash_handle = handle.clone();
        web_auth::on_page_hash_change(move |hash| {
            if matches!(links::parse_auth_hash(&hash), Some(links::AuthLink::Setup(_))) {
                if let Some(window) = web_sys::window() {
                    let _ = window.location().reload();
                }
                return;
            }
            hash_handle.update(move |s, tx| {
                if s.screen == crate::state::Screen::Main {
                    s.open_address(&hash, tx);
                }
            });
        });
    }

    // Wire native notification click -> focus app and open that chat.
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    {
        let click_handle = handle.clone();
        rune_notify::on_click(move |click| {
            let session = click.get("session").map(str::to_owned);
            click_handle.show();
            click_handle.focus();
            if let Some(sid) = session {
                click_handle.update(move |s, tx| s.open_session(sid, tx));
            }
        });
    }

    // Wire background HTTP + WebSocket bridge into Rune's UI state.
    let backend_handle = handle.clone();
    let bridge = Arc::new(BackendBridge::spawn(move |event| {
        backend_handle.update(move |s, tx| s.apply_event(event, tx));
    }));

    let attach_handle = handle.clone();
    let attach_bridge = bridge.clone();
    attach_handle.update(move |s, _| s.attach_backend(attach_bridge));

    #[cfg(not(target_arch = "wasm32"))]
    if !headless {
        bridge.send(crate::backend::BackendCmd::StartAutoUpdater);
    }

    // Native system tray (Linux SNI, macOS NSStatusItem, Windows Shell_NotifyIcon).
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    if let Some(tray) = setup_tray(handle.clone()) {
        handle.update(move |s, _| s.machines.tray = Some(tray));
    }

    app.run();

    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    if !headless {
        updater::finish_pending_relaunch();
    }
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
fn tray_menu(sharing: bool) -> Vec<TrayItem> {
    let mut menu = vec![
        TrayItem::Action {
            id: "show".into(),
            label: "Show Nako".into(),
            enabled: true,
        },
        TrayItem::Action {
            id: "new".into(),
            label: "New Chat".into(),
            enabled: true,
        },
    ];
    if sharing {
        menu.push(TrayItem::Action {
            id: "stop-sharing".into(),
            label: "Stop Sharing This Computer".into(),
            enabled: true,
        });
    }
    menu.extend([
        TrayItem::Separator,
        TrayItem::Action {
            id: "signout".into(),
            label: "Sign Out".into(),
            enabled: true,
        },
        TrayItem::Action {
            id: "quit".into(),
            label: "Quit Nako".into(),
            enabled: true,
        },
    ]);

    menu
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
fn update_tray(tray: &Tray, sharing: bool) {
    tray.set_menu(tray_menu(sharing));
    tray.set_tooltip(if sharing { "Nako is sharing this computer" } else { "Nako" });
    if let Ok(mut icon) = TrayIcon::from_png(NAKO_AVATAR_PNG) {
        if sharing {
            // Recording dot with a dark rim so it stays visible on either taskbar theme.
            let size = icon.width.min(icon.height) as i32;
            let center = size * 3 / 4;
            for (i, pixel) in icon.rgba.chunks_exact_mut(4).enumerate() {
                let x = (i as u32 % icon.width) as i32 - center;
                let y = (i as u32 / icon.width) as i32 - center;
                let d = x * x + y * y;
                if d <= (size / 4).pow(2) {
                    pixel.copy_from_slice(if d <= (size / 5).pow(2) {
                        &[248, 70, 76, 255]
                    } else {
                        &[24, 24, 27, 255]
                    });
                }
            }
        }
        let _ = tray.set_icon(icon);
    }
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
fn setup_tray(handle: AppHandle<AppState>) -> Option<Tray> {
    let icon = TrayIcon::from_png(NAKO_AVATAR_PNG).ok()?;
    let spec = TraySpec::new("bot.nako.desktop.rune", "Nako", icon).menu(tray_menu(false));
    Tray::new(spec, move |event| match event {
        TrayEvent::Activate { .. } => {
            if handle.is_visible() {
                handle.focus();
            } else {
                handle.show();
                handle.focus();
            }
        }
        TrayEvent::Menu(id) => match id.as_str() {
            "show" => {
                handle.show();
                handle.focus();
            }
            "new" => {
                handle.show();
                handle.focus();
                handle.update(|s, tx| s.open_new_chat(tx));
            }
            "stop-sharing" => handle.update(|s, _| s.stop_sharing()),
            "signout" => {
                handle.show();
                handle.focus();
                handle.update(|s, tx| s.sign_out(tx));
            }
            "quit" => {
                handle.quit();
            }
            _ => {}
        },
        _ => {}
    })
    .ok()
}
