#![forbid(unsafe_code)]

#[cfg(not(target_arch = "wasm32"))]
pub mod native;
#[cfg(target_arch = "wasm32")]
pub mod web_auth;
#[cfg(target_arch = "wasm32")]
pub mod web_push;

/// The desktop app's loopback sign-in request, checked the same way the server checks it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopLink {
    pub port: u16,
    pub state: String,
    pub challenge: String,
}
