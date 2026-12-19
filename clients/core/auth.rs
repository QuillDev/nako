use crate::{api, contracts};
#[cfg(any(target_os = "ios", test))]
use crate::links;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use sha2::{Digest, Sha256};
#[cfg(target_os = "ios")]
use std::net::{Ipv4Addr, SocketAddrV4};
#[cfg(any(target_os = "ios", test))]
use std::net::SocketAddr;
#[cfg(any(target_os = "ios", test))]
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
#[cfg(any(target_os = "ios", test))]
use tokio::net::TcpStream;
#[cfg(any(target_os = "ios", test))]
use tokio::sync::oneshot;
use url::Url;

const SIGNED_IN_HTML: &str = r#"<!doctype html><meta charset=utf-8><title>Nako</title><body style="background:#09090b;color:#ececef;font:16px Inter,system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0"><div style="text-align:center"><p style="margin:0 0 6px;font-weight:500">Signed in to Nako</p><p style="margin:0;color:#8e8e99;font-size:14px">You can close this tab and go back to the app.</p></div></body>"#;

#[cfg(any(target_os = "ios", test))]
static PENDING_CALLBACK_URL: OnceLock<Mutex<Option<oneshot::Sender<String>>>> = OnceLock::new();

#[cfg(any(target_os = "ios", test))]
#[derive(Clone, Debug)]
struct IosAuthBridgeConfig {
    addr: SocketAddr,
    token: String,
}

#[cfg(target_os = "ios")]
fn ios_auth_bridge_from_env() -> Option<IosAuthBridgeConfig> {
    let port: u16 = std::env::var("NAKO_IOS_AUTH_PORT")
        .ok()
        .and_then(|raw| raw.trim().parse().ok())
        .filter(|&p| p > 0)?;
    let token = std::env::var("NAKO_IOS_AUTH_TOKEN")
        .ok()
        .filter(|s| !s.is_empty())?;
    Some(IosAuthBridgeConfig {
        addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)),
        token,
    })
}

/// Forwards an incoming `nako://callback?...` URL from `App::on_open_url` to an active iOS sign-in.
/// Returns `true` if the URL was a sign-in callback (whether or not a sign-in was waiting).
#[cfg(any(target_os = "ios", test))]
#[cfg_attr(test, allow(dead_code))]
pub fn deliver_callback_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != links::MOBILE_CALLBACK_SCHEME
        || (parsed.host_str() != Some("callback") && parsed.path() != "/callback")
    {
        return false;
    }
    if let Some(slot) = PENDING_CALLBACK_URL.get()
        && let Ok(mut guard) = slot.lock()
        && let Some(tx) = guard.take()
    {
        let _ = tx.send(raw.to_owned());
    }
    true
}

#[cfg(any(target_os = "ios", test))]
fn extract_callback_code(raw_url: &str, expected_state: &str) -> Option<String> {
    let parsed = Url::parse(raw_url).ok()?;
    let valid_target = (parsed.scheme() == links::MOBILE_CALLBACK_SCHEME
        && (parsed.host_str() == Some("callback") || parsed.path() == "/callback"))
        || (parsed.scheme() == "http" && parsed.path() == "/callback");
    if !valid_target {
        return None;
    }
    let mut got_state = None;
    let mut got_code = None;
    for (k, v) in parsed.query_pairs() {
        if k == "state" {
            got_state = Some(v.into_owned());
        } else if k == "code" {
            got_code = Some(v.into_owned());
        }
    }
    if got_state.as_deref() == Some(expected_state) {
        got_code.filter(|c| !c.is_empty())
    } else {
        None
    }
}

pub struct PendingSignIn {
    pub browser_url: String,
    /// True when the native host presents an in-app authentication sheet (iOS
    /// `ASWebAuthenticationSession`), so the UI should not also launch an external browser.
    pub uses_native_session: bool,
    origin: String,
    state: String,
    verifier: String,
    listener: TcpListener,
    #[cfg(any(target_os = "ios", test))]
    ios_bridge: Option<IosAuthBridgeConfig>,
    #[cfg(any(target_os = "ios", test))]
    url_rx: Option<oneshot::Receiver<String>>,
}

fn random_b64url() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Starts a PKCE sign-in matching Portal's `/#/desktop` handoff.
///
/// Desktop/Android use RFC 8252 loopback (`http://127.0.0.1:<port>/callback`).
/// iOS advertises `scheme=nako` for `ASWebAuthenticationSession` (`nako://callback`) while
/// keeping the loopback port as a fallback for older Portal web builds.
pub async fn begin_signin(origin: &str) -> Result<PendingSignIn, String> {
    #[cfg(target_os = "ios")]
    let ios_bridge = ios_auth_bridge_from_env();
    #[cfg(all(not(target_os = "ios"), test))]
    let ios_bridge: Option<IosAuthBridgeConfig> = None;

    #[cfg(any(target_os = "ios", test))]
    {
        begin_signin_with_bridge(origin, cfg!(target_os = "ios"), ios_bridge).await
    }
    #[cfg(not(any(target_os = "ios", test)))]
    {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Could not start local sign-in listener: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Could not read listener port: {e}"))?
            .port();

        let state = random_b64url();
        let verifier = random_b64url();
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));

        let mut params = url::form_urlencoded::Serializer::new(String::new());
        params.append_pair("port", &port.to_string());
        params.append_pair("state", &state);
        params.append_pair("challenge", &challenge);
        let browser_url = format!(
            "{}/#/desktop?{}",
            origin.trim_end_matches('/'),
            params.finish()
        );

        Ok(PendingSignIn {
            browser_url,
            uses_native_session: false,
            origin: origin.trim_end_matches('/').to_owned(),
            state,
            verifier,
            listener,
        })
    }
}

#[cfg(any(target_os = "ios", test))]
async fn begin_signin_with_bridge(
    origin: &str,
    include_mobile_scheme: bool,
    ios_bridge: Option<IosAuthBridgeConfig>,
) -> Result<PendingSignIn, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Could not start local sign-in listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not read listener port: {e}"))?
        .port();

    let state = random_b64url();
    let verifier = random_b64url();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));

    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("port", &port.to_string());
    if include_mobile_scheme {
        params.append_pair("scheme", links::MOBILE_CALLBACK_SCHEME);
    }
    params.append_pair("state", &state);
    params.append_pair("challenge", &challenge);
    let browser_url = format!(
        "{}/#/desktop?{}",
        origin.trim_end_matches('/'),
        params.finish()
    );

    let url_rx = if include_mobile_scheme && ios_bridge.is_none() {
        let (tx, rx) = oneshot::channel();
        let slot = PENDING_CALLBACK_URL.get_or_init(|| Mutex::new(None));
        if let Ok(mut guard) = slot.lock() {
            *guard = Some(tx);
        }
        Some(rx)
    } else {
        None
    };

    Ok(PendingSignIn {
        browser_url,
        uses_native_session: ios_bridge.is_some(),
        origin: origin.trim_end_matches('/').to_owned(),
        state,
        verifier,
        listener,
        ios_bridge,
        url_rx,
    })
}

impl PendingSignIn {
    /// Waits for the browser callback, then exchanges `(code, verifier)` for the portal cookie.
    pub async fn finish(mut self, timeout: Duration) -> Result<String, String> {
        let code = tokio::time::timeout(timeout, self.wait_for_any_code())
            .await
            .map_err(|_| "Sign-in timed out. Try again.".to_owned())??;

        let exchange = api::desktop_session(contracts::DesktopSessionQuery {
            code,
            verifier: self.verifier.clone(),
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;

        let response = exchange
            .request(&client, &self.origin)?
            .header(
                "User-Agent",
                if cfg!(target_os = "ios") {
                    "NakoIOS/0.1.0-canary.1 (Rune)"
                } else {
                    "NakoDesktop/0.1.0-canary.1 (Rune)"
                },
            )
            .send()
            .await
            .map_err(|e| format!("Sign-in exchange failed: {}", e.without_url()))?;

        for value in response.headers().get_all(reqwest::header::SET_COOKIE) {
            if let Ok(raw) = value.to_str()
                && let Some(pair) = raw.split(';').next()
            {
                let trimmed = pair.trim();
                if trimmed.starts_with("__Host-portal=") || trimmed.starts_with("portal=") {
                    let val = trimmed.split_once('=').map(|(_, v)| v).unwrap_or("");
                    if !val.is_empty() && val != "\"\"" {
                        return Ok(trimmed.to_owned());
                    }
                }
            }
        }

        Err(
            "Portal rejected the sign-in code. Make sure you are signed in in your browser."
                .to_owned(),
        )
    }

    async fn wait_for_any_code(&mut self) -> Result<String, String> {
        #[cfg(any(target_os = "ios", test))]
        if let Some(bridge) = self.ios_bridge.clone() {
            let bridge_fut = run_ios_auth_bridge(&bridge, &self.browser_url, &self.state);
            let loopback_fut = self.wait_for_code();
            tokio::pin!(bridge_fut);
            tokio::pin!(loopback_fut);
            return tokio::select! {
                res = &mut bridge_fut => res,
                res = &mut loopback_fut => res,
            };
        }
        #[cfg(any(target_os = "ios", test))]
        if let Some(url_rx) = self.url_rx.take() {
            let expected_state = self.state.clone();
            let url_fut = async move {
                let raw = url_rx
                    .await
                    .map_err(|_| "Sign-in was interrupted. Try again.".to_owned())?;
                extract_callback_code(&raw, &expected_state)
                    .ok_or_else(|| "This isn't a sign-in this app started.".to_owned())
            };
            let loopback_fut = self.wait_for_code();
            tokio::pin!(url_fut);
            tokio::pin!(loopback_fut);
            return tokio::select! {
                res = &mut url_fut => res,
                res = &mut loopback_fut => res,
            };
        }
        self.wait_for_code().await
    }

    async fn wait_for_code(&self) -> Result<String, String> {
        loop {
            let (mut stream, _) = self
                .listener
                .accept()
                .await
                .map_err(|e| format!("Callback accept failed: {e}"))?;

            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let target = req
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/");

            let parsed = Url::parse(&format!("http://127.0.0.1{target}")).ok();
            let valid_code = parsed.as_ref().and_then(|url| {
                if url.path() != "/callback" {
                    return None;
                }
                let mut got_state = None;
                let mut got_code = None;
                for (k, v) in url.query_pairs() {
                    if k == "state" {
                        got_state = Some(v.into_owned());
                    } else if k == "code" {
                        got_code = Some(v.into_owned());
                    }
                }
                if got_state.as_deref() == Some(self.state.as_str()) {
                    got_code.filter(|c| !c.is_empty())
                } else {
                    None
                }
            });

            if let Some(code) = valid_code {
                let body = SIGNED_IN_HTML;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
                return Ok(code);
            }

            let body = "This isn't a sign-in this app started.";
            let resp = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    }
}

#[cfg(any(target_os = "ios", test))]
async fn run_ios_auth_bridge(
    bridge: &IosAuthBridgeConfig,
    browser_url: &str,
    expected_state: &str,
) -> Result<String, String> {
    let mut stream = TcpStream::connect(bridge.addr)
        .await
        .map_err(|e| format!("Could not connect to iOS sign-in bridge: {e}"))?;
    let payload = format!("{}\n{}\n", bridge.token, browser_url);
    stream
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("Could not start iOS sign-in session: {e}"))?;
    stream
        .flush()
        .await
        .map_err(|e| format!("Could not start iOS sign-in session: {e}"))?;

    let mut buf = Vec::with_capacity(512);
    let mut byte = [0u8; 1];
    while buf.len() < 4096 {
        match stream.read(&mut byte).await {
            Ok(0) => break,
            Ok(_) if byte[0] == b'\n' => break,
            Ok(_) if byte[0] != b'\r' => buf.push(byte[0]),
            Ok(_) => {}
            Err(e) => return Err(format!("iOS sign-in session failed: {e}")),
        }
    }
    let line = String::from_utf8_lossy(&buf);
    let trimmed = line.trim();
    if let Some(callback_url) = trimmed.strip_prefix("OK ") {
        extract_callback_code(callback_url, expected_state)
            .ok_or_else(|| "This isn't a sign-in this app started.".to_owned())
    } else if trimmed == "CANCEL" {
        Err("Sign-in cancelled.".to_owned())
    } else if let Some(msg) = trimmed.strip_prefix("ERR ") {
        Err(msg.to_owned())
    } else {
        Err("iOS sign-in session ended unexpectedly.".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pkce_loopback_exchanges_code_for_portal_cookie() {
        // Spin up a minimal Portal server checking SHA-256(verifier) == challenge.
        let portal = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let portal_port = portal.local_addr().unwrap().port();
        let origin = format!("http://127.0.0.1:{portal_port}");

        let pending = begin_signin(&origin).await.unwrap();
        let browser = Url::parse(&pending.browser_url).unwrap();
        let frag = browser.fragment().unwrap();
        let qs = frag.split_once('?').unwrap().1;
        let params: std::collections::HashMap<String, String> =
            url::form_urlencoded::parse(qs.as_bytes())
                .into_owned()
                .collect();
        let cb_port: u16 = params["port"].parse().unwrap();
        let state = params["state"].clone();
        let challenge = params["challenge"].clone();

        let server_task = tokio::spawn(async move {
            let (mut sock, _) = portal.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req.lines().next().unwrap().split_whitespace().nth(1).unwrap();
            let parsed = Url::parse(&format!("http://127.0.0.1{path}")).unwrap();
            let q: std::collections::HashMap<String, String> = parsed
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            assert_eq!(q.get("code").map(String::as_str), Some("one-time-code"));
            let proof = URL_SAFE_NO_PAD.encode(Sha256::digest(q["verifier"].as_bytes()));
            assert_eq!(proof, challenge);
            let resp = "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: portal=tok-abc; HttpOnly; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let finish_task = tokio::spawn(pending.finish(Duration::from_secs(5)));

        // Simulate browser redirecting to the loopback callback.
        let cb_url = format!("http://127.0.0.1:{cb_port}/callback?state={state}&code=one-time-code");
        let cb_resp = reqwest::get(&cb_url).await.unwrap();
        assert_eq!(cb_resp.status().as_u16(), 200);

        let cookie = finish_task.await.unwrap().unwrap();
        server_task.await.unwrap();
        assert_eq!(cookie, "portal=tok-abc");
    }

    #[tokio::test]
    async fn ios_auth_bridge_exchanges_custom_scheme_callback_for_cookie() {
        let portal = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let portal_port = portal.local_addr().unwrap().port();
        let origin = format!("http://127.0.0.1:{portal_port}");

        let bridge_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bridge_addr = bridge_listener.local_addr().unwrap();
        let bridge_token = "test-ios-auth-token".to_owned();

        let pending = begin_signin_with_bridge(
            &origin,
            true,
            Some(IosAuthBridgeConfig {
                addr: bridge_addr,
                token: bridge_token.clone(),
            }),
        )
        .await
        .unwrap();
        assert!(pending.uses_native_session);

        let browser = Url::parse(&pending.browser_url).unwrap();
        let qs = browser.fragment().unwrap().split_once('?').unwrap().1;
        let params: std::collections::HashMap<String, String> =
            url::form_urlencoded::parse(qs.as_bytes())
                .into_owned()
                .collect();
        assert_eq!(params.get("scheme").map(String::as_str), Some("nako"));
        let state = params["state"].clone();
        let challenge = params["challenge"].clone();

        let bridge_task = tokio::spawn(async move {
            let (mut sock, _) = bridge_listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            let mut lines = req.lines();
            assert_eq!(lines.next(), Some(bridge_token.as_str()));
            let sent_url = lines.next().unwrap();
            assert!(sent_url.contains("scheme=nako"));
            let reply = format!("OK nako://callback?state={state}&code=ios-code-123\n");
            sock.write_all(reply.as_bytes()).await.unwrap();
        });

        let server_task = tokio::spawn(async move {
            let (mut sock, _) = portal.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req.lines().next().unwrap().split_whitespace().nth(1).unwrap();
            let parsed = Url::parse(&format!("http://127.0.0.1{path}")).unwrap();
            let q: std::collections::HashMap<String, String> = parsed
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            assert_eq!(q.get("code").map(String::as_str), Some("ios-code-123"));
            let proof = URL_SAFE_NO_PAD.encode(Sha256::digest(q["verifier"].as_bytes()));
            assert_eq!(proof, challenge);
            let resp = "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: __Host-portal=ios-tok; HttpOnly; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let cookie = pending.finish(Duration::from_secs(5)).await.unwrap();
        bridge_task.await.unwrap();
        server_task.await.unwrap();
        assert_eq!(cookie, "__Host-portal=ios-tok");
    }

    #[tokio::test]
    async fn ios_auth_bridge_reports_cancel() {
        let bridge_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bridge_addr = bridge_listener.local_addr().unwrap();
        let pending = begin_signin_with_bridge(
            "http://127.0.0.1:9",
            true,
            Some(IosAuthBridgeConfig {
                addr: bridge_addr,
                token: "tok".to_owned(),
            }),
        )
        .await
        .unwrap();

        let bridge_task = tokio::spawn(async move {
            let (mut sock, _) = bridge_listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await.unwrap();
            sock.write_all(b"CANCEL\n").await.unwrap();
        });

        let err = pending.finish(Duration::from_secs(5)).await.unwrap_err();
        assert_eq!(err, "Sign-in cancelled.");
        bridge_task.await.unwrap();
    }
}
