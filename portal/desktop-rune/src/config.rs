use serde::{Deserialize, Serialize};
#[cfg(not(target_arch = "wasm32"))]
use std::fs;
#[cfg(not(target_arch = "wasm32"))]
use std::path::PathBuf;

pub const DEFAULT_ORIGIN: &str = "https://portal.nako.bot";
#[cfg(target_arch = "wasm32")]
const WEB_CONFIG_STORAGE_KEY: &str = "nako-desktop-rune.config";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemePref {
    #[default]
    System,
    Dark,
    Light,
}

impl ThemePref {
    pub fn is_dark(self, system_dark: bool) -> bool {
        match self {
            Self::System => system_dark,
            Self::Dark => true,
            Self::Light => false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub origin: Option<String>,
    pub cookie: Option<String>,
    pub theme: ThemePref,
    pub sidebar_open: bool,
    pub notifications: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            origin: None,
            cookie: None,
            theme: ThemePref::System,
            sidebar_open: true,
            notifications: true,
        }
    }
}

impl AppConfig {
    #[cfg(not(target_arch = "wasm32"))]
    pub fn path() -> Option<PathBuf> {
        std::env::var_os("NAKO_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(dirs::config_dir)
            .map(|dir| dir.join("nako-desktop-rune").join("config.json"))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn load() -> Self {
        let mut cfg = Self::path()
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|raw| serde_json::from_str::<Self>(&raw).ok())
            .unwrap_or_default();

        if let Ok(origin) = std::env::var("NAKO_PORTAL_ORIGIN") {
            let trimmed = normalize_origin(&origin);
            if !trimmed.is_empty() {
                cfg.origin = Some(trimmed);
            }
        }
        if let Ok(cookie) = std::env::var("NAKO_PORTAL_COOKIE") {
            let trimmed = cookie.trim().to_owned();
            if !trimmed.is_empty() {
                cfg.cookie = Some(trimmed);
            }
        }
        cfg
    }

    #[cfg(target_arch = "wasm32")]
    pub fn load() -> Self {
        let mut cfg = web_sys::window()
            .and_then(|w| w.local_storage().ok().flatten())
            .and_then(|storage| storage.get_item(WEB_CONFIG_STORAGE_KEY).ok().flatten())
            .and_then(|raw| serde_json::from_str::<Self>(&raw).ok())
            .unwrap_or_default();
        cfg.origin = Some(browser_origin());
        cfg.cookie = None;
        cfg
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn save(&self) {
        let Some(path) = Self::path() else { return };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(self) {
            let _ = fs::write(&path, json);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
            }
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub fn save(&self) {
        let mut copy = self.clone();
        copy.cookie = None;
        if let Some(storage) = web_sys::window().and_then(|w| w.local_storage().ok().flatten())
            && let Ok(json) = serde_json::to_string(&copy)
        {
            let _ = storage.set_item(WEB_CONFIG_STORAGE_KEY, &json);
        }
    }
}

#[cfg(target_arch = "wasm32")]
fn browser_origin() -> String {
    web_sys::window()
        .and_then(|w| w.location().origin().ok())
        .map(|o| normalize_origin(&o))
        .filter(|o| !o.is_empty())
        .unwrap_or_else(|| DEFAULT_ORIGIN.to_owned())
}

/// Normalizes a user-entered server URL into `scheme://host[:port]` without trailing slashes.
pub fn normalize_origin(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_owned()
    } else if trimmed.starts_with("127.0.0.1") || trimmed.starts_with("localhost") {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    match url::Url::parse(&with_scheme) {
        Ok(parsed) => {
            let mut out = format!("{}://{}", parsed.scheme(), parsed.host_str().unwrap_or(""));
            if let Some(port) = parsed.port() {
                out.push(':');
                out.push_str(&port.to_string());
            }
            out
        }
        Err(_) => trimmed.trim_end_matches('/').to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_user_origins() {
        assert_eq!(
            normalize_origin("portal.nako.bot/"),
            "https://portal.nako.bot"
        );
        assert_eq!(
            normalize_origin("https://portal.nako.bot/foo"),
            "https://portal.nako.bot"
        );
        assert_eq!(normalize_origin("127.0.0.1:8787/"), "http://127.0.0.1:8787");
        assert_eq!(normalize_origin("localhost:3000"), "http://localhost:3000");
        assert_eq!(normalize_origin("  "), "");
    }
}
