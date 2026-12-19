#![cfg_attr(not(target_os = "ios"), forbid(unsafe_code))]
#![cfg_attr(target_os = "ios", deny(unsafe_code))]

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
mod model;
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
#[cfg(all(test, not(any(target_arch = "wasm32", target_os = "android", target_os = "ios"))))]
mod tests;

use crate::backend::BackendBridge;
use crate::state::{ActiveRoute, AppState, SettingsPage};
use rune::{AppHandle, AppSpec, TextEdit};
use std::sync::{Arc, OnceLock};

#[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
use crate::state::NAKO_AVATAR_PNG;
#[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
use rune::{Titlebar, Tray, TrayEvent, TrayIcon, TrayItem, TraySpec};

static WAKE_SLOT: OnceLock<AppHandle<AppState>> = OnceLock::new();

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = setVisibleBottom)]
pub fn set_visible_bottom(bottom: Option<f32>) {
    if let Some(app) = WAKE_SLOT.get() {
        app.update_if(move |s, _| {
            let changed = s.visible_bottom != bottom;
            s.visible_bottom = bottom;
            changed
        });
    }
}

fn init_state() -> AppState {
    let img_waker: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {
        if let Some(handle) = WAKE_SLOT.get() {
            handle.wake();
        }
    });
    AppState::new(img_waker)
}

fn build_app(headless: bool) -> (rune::App<AppState>, AppHandle<AppState>) {
    #[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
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
            s.poll_desktops(tx);
            s.poll_account_signin(now);
            s.poll_services(now);
            let feedback_changed = s.poll_feedback(now);
            let video_changed = s.poll_video(tx);
            let sidebar_changed = s.poll_sidebar(now, tx);
            s.finish_viewer_frame()
                || s.finish_desktop_frame()
                || s.finish_preview_decode(tx)
                || (s.lightbox.animating() && s.lightbox.poll(now, tx))
                || sidebar_changed
                || video_changed
                || feedback_changed
        }),
        ..AppSpec::new("Nako", (1180.0, 780.0), init_state, ui::view)
    };

    // The serif face of the new-chat greeting.
    rune::text::add_font(&include_bytes!("../assets/fonts/InstrumentSerif-normal.ttf")[..]);
    rune::text::add_font(&include_bytes!("../assets/fonts/InstrumentSerif-italic.ttf")[..]);

    #[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
    if !headless {
        rune::fast_exit(updater::finish_pending_relaunch);
    }

    let app = nako_rune_ui::input_app(spec).on_key_capture(ui::handle_global_keys);
    #[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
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
    #[cfg(target_os = "ios")]
    let app = app.on_open_url(|s, url, tx| {
        if !crate::auth::deliver_callback_url(url) {
            s.open_notification(url, tx);
        }
    });
    let app = app.on_visibility(|s, visible, _| {
        if visible {
            // The socket may have died while the app was hidden, with nothing to say so.
            s.relink();
            s.load_services();
        } else {
            s.hide_desktops();
            s.hide_video();
            s.store_drafts();
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        s.set_on_screen(visible);
    });

    let handle = app.handle();
    let _ = WAKE_SLOT.set(handle.clone());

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
    #[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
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

    #[cfg(not(any(target_arch = "wasm32", target_os = "ios")))]
    if !headless {
        bridge.send(crate::backend::BackendCmd::StartAutoUpdater);
    }
    #[cfg(any(target_arch = "wasm32", target_os = "ios"))]
    let _ = headless;

    (app, handle)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen(start))]
pub fn start() {
    #[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
    let headless = std::env::args().any(|a| a == "--scene" || a == "--snap");
    #[cfg(any(target_arch = "wasm32", target_os = "android", target_os = "ios"))]
    let headless = false;

    let (app, _handle) = build_app(headless);

    // Native system tray (Linux SNI, macOS NSStatusItem, Windows Shell_NotifyIcon).
    #[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
    let _tray = setup_tray(_handle.clone());

    app.run();

    #[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
    if !headless {
        updater::finish_pending_relaunch();
    }
}

/// C entrypoint for the iOS UIKit/SwiftUI host (`clients/ios/`).
/// Returns a +1 retained `RuneView *` (`UIView *`) owned by the caller.
#[cfg(target_os = "ios")]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn nako_ios_create_view() -> *mut std::ffi::c_void {
    let (app, _) = build_app(false);
    rune::ios::view_app(app)
}

rune::android_main!(start);

#[cfg(not(any(target_arch = "wasm32", target_os = "android", target_os = "ios")))]
fn setup_tray(handle: AppHandle<AppState>) -> Option<Tray> {
    let icon = TrayIcon::from_png(NAKO_AVATAR_PNG).ok()?;
    let spec = TraySpec::new("bot.nako.desktop.rune", "Nako", icon).menu(vec![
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
