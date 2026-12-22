#![forbid(unsafe_code)]

#[cfg(not(target_arch = "wasm32"))]
pub mod native;
#[cfg(target_arch = "wasm32")]
pub mod web_auth;
#[cfg(target_arch = "wasm32")]
pub mod web_push;

/// Allowed custom URL scheme for native mobile sign-in callbacks (iOS `ASWebAuthenticationSession`).
pub const MOBILE_CALLBACK_SCHEME: &str = "nako";

/// The browser checks the loopback port or scheme, state and challenge. Portal receives only the challenge.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopLink {
    pub port: Option<u16>,
    pub scheme: Option<String>,
    pub state: String,
    pub challenge: String,
}

impl DesktopLink {
    /// Builds the callback redirect target for the browser handoff.
    pub fn callback_url(&self, code: &str) -> Option<String> {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("code", code)
            .append_pair("state", &self.state)
            .finish();
        if let Some(scheme) = &self.scheme {
            Some(format!("{scheme}://callback?{query}"))
        } else {
            self.port
                .map(|port| format!("http://127.0.0.1:{port}/callback?{query}"))
        }
    }
}
