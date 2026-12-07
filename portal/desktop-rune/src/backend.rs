use crate::auth;
use crate::model::{
    AgentBuild, CommandItem, Live, LiveMessage, LiveTool, Me, ModelChoice, ModelSelection,
    OpenSession, PortalRequest, QueuedMessage, SearchHit, SessionRow,
};
use futures_util::{SinkExt, StreamExt};
use reqwest::header::{COOKIE, HeaderMap, HeaderValue, ORIGIN, USER_AGENT};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const UA: &str = "NakoDesktop/0.1.0-canary.1 (Rune)";

#[derive(Debug)]
pub enum BackendCmd {
    Connect {
        origin: String,
        cookie: Option<String>,
    },
    StartSignIn {
        origin: String,
    },
    CancelSignIn,
    RefreshSessions,
    LoadSession {
        id: String,
        refresh: bool,
    },
    LoadOlder {
        id: String,
        before: i64,
    },
    Watch {
        session: Option<String>,
        looking: bool,
    },
    SendMessage {
        session: Option<String>,
        text: String,
        files: Vec<PathBuf>,
        model: Option<ModelSelection>,
        client_id: String,
    },
    RunCommand {
        session: String,
        text: String,
    },
    StopTurn {
        session: String,
    },
    AnswerRequest {
        request_id: String,
        result: Value,
    },
    PinSession {
        session: String,
        pinned: bool,
    },
    ArchiveSession {
        session: String,
        archived: bool,
    },
    RenameSession {
        session: String,
        title: String,
    },
    SetSessionModel {
        session: String,
        pick: ModelSelection,
    },
    Search {
        query: String,
    },
    FetchFile {
        url: String,
    },
    SignOut,
}

#[derive(Debug)]
pub enum BackendEvent {
    MeLoaded {
        origin: String,
        me: Me,
    },
    SignedOut,
    SignInUrl {
        url: String,
    },
    SignInComplete {
        origin: String,
        cookie: String,
    },
    SignInFailed(String),
    WsLinked(bool),
    HubConnected(Option<AgentBuild>),
    HubDisconnected,
    AgentBuild(AgentBuild),
    SessionsLoaded(Vec<SessionRow>),
    CommandsLoaded(Vec<CommandItem>),
    DefaultModelLoaded(ModelChoice),
    SessionLoaded {
        session: OpenSession,
        refresh: bool,
    },
    OlderLoaded {
        session_id: String,
        older: OpenSession,
    },
    SessionModelLoaded {
        session_id: String,
        choice: ModelChoice,
    },
    StatusChanged {
        session: String,
        status: Option<String>,
        unread: bool,
    },
    RequestAdded {
        session: String,
        request: PortalRequest,
    },
    RequestClosed {
        session: String,
        id: String,
    },
    Alert {
        session: Option<String>,
        title: String,
        body: String,
    },
    SessionMoved {
        from: String,
        to: String,
    },
    TurnStarted {
        session: String,
    },
    LiveMessageUpdate {
        session: String,
        message: LiveMessage,
    },
    LiveToolUpdate {
        session: String,
        tool: LiveTool,
    },
    MessageQueued {
        session: String,
        item: QueuedMessage,
    },
    MessageSteered {
        session: String,
        id: String,
    },
    TurnSynced {
        session: String,
        live: Option<Live>,
        queued: Vec<QueuedMessage>,
    },
    TurnCompleted {
        session: String,
    },
    SessionTitleChanged {
        session: String,
        title: String,
    },
    SessionCreated {
        session: String,
    },
    CommandOutput {
        session: String,
        text: String,
    },
    SearchResults {
        query: String,
        hits: Vec<SearchHit>,
    },
    FileFetched {
        url: String,
        bytes: Vec<u8>,
    },
    Error(String),
}

pub struct BackendBridge {
    tx: mpsc::UnboundedSender<BackendCmd>,
}

impl BackendBridge {
    pub fn spawn(emit: impl Fn(BackendEvent) + Send + Sync + 'static) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let emit = std::sync::Arc::new(emit);
        std::thread::Builder::new()
            .name("nako-backend".into())
            .spawn(move || {
                let rt = match tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(e) => {
                        emit(BackendEvent::Error(format!("Failed to start runtime: {e}")));
                        return;
                    }
                };
                rt.block_on(run_worker(rx, emit));
            })
            .expect("spawn backend thread");
        Self { tx }
    }

    pub fn send(&self, cmd: BackendCmd) {
        let _ = self.tx.send(cmd);
    }
}

struct SessionCreds {
    origin: String,
    cookie: Option<String>,
    http: reqwest::Client,
}

impl SessionCreds {
    fn new(origin: String, cookie: Option<String>) -> Self {
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static(UA));
        if let Ok(val) = HeaderValue::from_str(&origin) {
            headers.insert(ORIGIN, val);
        }
        if let Some(ref c) = cookie
            && let Ok(val) = HeaderValue::from_str(c)
        {
            headers.insert(COOKIE, val);
        }
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            cookie,
            http,
        }
    }

    fn url(&self, path: &str) -> String {
        if path.starts_with("http://") || path.starts_with("https://") {
            path.to_owned()
        } else {
            format!("{}{}", self.origin, path)
        }
    }

    async fn get_json<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T, String> {
        let resp = self
            .http
            .get(self.url(path))
            .send()
            .await
            .map_err(|e| format!("Network error: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 401 {
            return Err("401".to_owned());
        }
        if !status.is_success() {
            return Err(extract_error(&text, status.as_u16()));
        }
        serde_json::from_str(&text).map_err(|e| format!("Decode error on {path}: {e}"))
    }

    async fn post_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        body: Value,
    ) -> Result<T, String> {
        let resp = self
            .http
            .post(self.url(path))
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Network error: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 401 {
            return Err("401".to_owned());
        }
        if !status.is_success() {
            return Err(extract_error(&text, status.as_u16()));
        }
        if text.trim().is_empty() {
            serde_json::from_str("null").map_err(|e| format!("Decode error: {e}"))
        } else {
            serde_json::from_str(&text).map_err(|e| format!("Decode error on {path}: {e}"))
        }
    }
}

fn extract_error(body: &str, status: u16) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_owned))
        .unwrap_or_else(|| format!("Request failed (HTTP {status})"))
}

async fn run_worker(
    mut rx: mpsc::UnboundedReceiver<BackendCmd>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    let mut creds: Option<std::sync::Arc<SessionCreds>> = None;
    let mut ws_abort: Option<tokio::task::AbortHandle> = None;
    let mut ws_out: Option<mpsc::UnboundedSender<String>> = None;
    let mut signin_abort: Option<tokio::task::AbortHandle> = None;
    let mut watched_session: Option<String> = None;
    let mut is_looking = true;

    while let Some(cmd) = rx.recv().await {
        match cmd {
            BackendCmd::Connect { origin, cookie } => {
                if let Some(handle) = ws_abort.take() {
                    handle.abort();
                }
                ws_out = None;

                let c = std::sync::Arc::new(SessionCreds::new(origin.clone(), cookie));
                creds = Some(c.clone());

                match c.get_json::<Me>("/api/me").await {
                    Ok(me) => {
                        let signed_in = me.signed_in;
                        emit(BackendEvent::MeLoaded {
                            origin: origin.clone(),
                            me,
                        });
                        if signed_in {
                            // Start WS loop and load initial data in parallel.
                            let (out_tx, out_rx) = mpsc::unbounded_channel();
                            ws_out = Some(out_tx.clone());
                            let _ = out_tx.send(
                                json!({ "watch": watched_session, "looking": is_looking })
                                    .to_string(),
                            );
                            let ws_creds = c.clone();
                            let ws_emit = emit.clone();
                            let handle = tokio::spawn(async move {
                                run_ws_loop(ws_creds, out_rx, ws_emit).await;
                            });
                            ws_abort = Some(handle.abort_handle());

                            spawn_initial_loads(c, emit.clone());
                        }
                    }
                    Err(err) if err == "401" => {
                        emit(BackendEvent::SignedOut);
                    }
                    Err(err) => {
                        emit(BackendEvent::Error(format!(
                            "Could not reach {origin}: {err}"
                        )));
                    }
                }
            }

            BackendCmd::StartSignIn { origin } => {
                if let Some(handle) = signin_abort.take() {
                    handle.abort();
                }
                match auth::begin_signin(&origin).await {
                    Ok(pending) => {
                        let url = pending.browser_url.clone();
                        emit(BackendEvent::SignInUrl { url });
                        let emit_done = emit.clone();
                        let origin_done = origin.clone();
                        let handle = tokio::spawn(async move {
                            match pending.finish(Duration::from_secs(300)).await {
                                Ok(cookie) => {
                                    emit_done(BackendEvent::SignInComplete {
                                        origin: origin_done,
                                        cookie,
                                    });
                                }
                                Err(err) => {
                                    emit_done(BackendEvent::SignInFailed(err));
                                }
                            }
                        });
                        signin_abort = Some(handle.abort_handle());
                    }
                    Err(err) => emit(BackendEvent::SignInFailed(err)),
                }
            }

            BackendCmd::CancelSignIn => {
                if let Some(handle) = signin_abort.take() {
                    handle.abort();
                }
            }

            BackendCmd::RefreshSessions => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        match c.get_json::<Vec<SessionRow>>("/api/sessions").await {
                            Ok(rows) => emit(BackendEvent::SessionsLoaded(rows)),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadSession { id, refresh } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!("/api/sessions/{}?paging=row", encode_seg(&id));
                        match c.get_json::<OpenSession>(&path).await {
                            Ok(mut session) => {
                                // Drain continuation pages if any.
                                let mut next = session.next;
                                while let Some(from) = next {
                                    let p = format!(
                                        "/api/sessions/{}?paging=row&since={from}",
                                        encode_seg(&id)
                                    );
                                    match c.get_json::<OpenSession>(&p).await {
                                        Ok(page) => {
                                            session.messages.extend(page.messages);
                                            next = page.next.filter(|&n| n > from);
                                        }
                                        Err(_) => break,
                                    }
                                }
                                emit(BackendEvent::SessionLoaded { session, refresh });
                            }
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                        if !refresh {
                            let model_path = format!("/api/sessions/{}/model", encode_seg(&id));
                            if let Ok(choice) = c.get_json::<ModelChoice>(&model_path).await {
                                emit(BackendEvent::SessionModelLoaded {
                                    session_id: id,
                                    choice,
                                });
                            }
                        }
                    });
                }
            }

            BackendCmd::LoadOlder { id, before } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!(
                            "/api/sessions/{}?paging=row&before={before}",
                            encode_seg(&id)
                        );
                        match c.get_json::<OpenSession>(&path).await {
                            Ok(older) => emit(BackendEvent::OlderLoaded {
                                session_id: id,
                                older,
                            }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::Watch { session, looking } => {
                watched_session = session.clone();
                is_looking = looking;
                if let Some(ref tx) = ws_out {
                    let _ = tx.send(json!({ "watch": session, "looking": looking }).to_string());
                }
            }

            BackendCmd::SendMessage {
                session,
                text,
                files,
                model,
                client_id,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let mut form = reqwest::multipart::Form::new().text("text", text);
                        if session.is_some() {
                            form = form.text("id", client_id);
                        }
                        if let Some(pick) = model
                            && let Ok(raw) = serde_json::to_string(&pick)
                        {
                            form = form.text("model", raw);
                        }
                        for path in files {
                            if let Ok(bytes) = tokio::fs::read(&path).await {
                                let name = path
                                    .file_name()
                                    .and_then(|n| n.to_str())
                                    .unwrap_or("attachment")
                                    .to_owned();
                                let part = reqwest::multipart::Part::bytes(bytes).file_name(name);
                                form = form.part("file", part);
                            }
                        }
                        let endpoint = match &session {
                            Some(id) => format!("/api/sessions/{}/messages", encode_seg(id)),
                            None => "/api/sessions".to_owned(),
                        };
                        let resp = c.http.post(c.url(&endpoint)).multipart(form).send().await;
                        match resp {
                            Ok(r) => {
                                let status = r.status();
                                let body = r.text().await.unwrap_or_default();
                                if status.as_u16() == 401 {
                                    emit(BackendEvent::SignedOut);
                                } else if !status.is_success() {
                                    emit(BackendEvent::Error(extract_error(
                                        &body,
                                        status.as_u16(),
                                    )));
                                } else if session.is_none()
                                    && let Ok(v) = serde_json::from_str::<Value>(&body)
                                    && let Some(new_id) = v.get("session").and_then(|s| s.as_str())
                                {
                                    emit(BackendEvent::SessionCreated {
                                        session: new_id.to_owned(),
                                    });
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(format!("Send failed: {e}"))),
                        }
                    });
                }
            }

            BackendCmd::RunCommand { session, text } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!("/api/sessions/{}/command", encode_seg(&session));
                        match c.post_json::<Value>(&path, json!({ "text": text })).await {
                            Ok(v) => {
                                let out = v
                                    .get("output")
                                    .or_else(|| v.get("text"))
                                    .or_else(|| v.get("message"))
                                    .and_then(|s| s.as_str())
                                    .unwrap_or("")
                                    .to_owned();
                                if !out.is_empty() {
                                    emit(BackendEvent::CommandOutput { session, text: out });
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::StopTurn { session } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!("/api/sessions/{}/stop", encode_seg(&session));
                        if let Err(e) = c.post_json::<Value>(&path, json!({})).await {
                            emit(BackendEvent::Error(e));
                        }
                    });
                }
            }

            BackendCmd::AnswerRequest { request_id, result } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!("/api/requests/{}", encode_seg(&request_id));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "result": result }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        }
                    });
                }
            }

            BackendCmd::PinSession { session, pinned } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!("/api/sessions/{}/pin", encode_seg(&session));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "pinned": pinned }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.get_json::<Vec<SessionRow>>("/api/sessions").await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::ArchiveSession { session, archived } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!("/api/sessions/{}/archive", encode_seg(&session));
                        if let Err(e) = c
                            .post_json::<Value>(&path, json!({ "archived": archived }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.get_json::<Vec<SessionRow>>("/api/sessions").await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::RenameSession { session, title } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!("/api/sessions/{}/title", encode_seg(&session));
                        if let Err(e) = c.post_json::<Value>(&path, json!({ "title": title })).await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.get_json::<Vec<SessionRow>>("/api/sessions").await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::SetSessionModel { session, pick } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        let path = format!("/api/sessions/{}/model", encode_seg(&session));
                        let body = serde_json::to_value(&pick).unwrap_or_else(|_| json!({}));
                        match c.post_json::<ModelChoice>(&path, body).await {
                            Ok(choice) => emit(BackendEvent::SessionModelLoaded {
                                session_id: session,
                                choice,
                            }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::Search { query } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let path = {
                        let mut ser = url::form_urlencoded::Serializer::new(String::new());
                        ser.append_pair("q", &query);
                        format!("/api/search?{}", ser.finish())
                    };
                    tokio::spawn(async move {
                        match c.get_json::<Vec<SearchHit>>(&path).await {
                            Ok(hits) => emit(BackendEvent::SearchResults { query, hits }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::FetchFile { url } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    tokio::spawn(async move {
                        if let Ok(resp) = c.http.get(c.url(&url)).send().await
                            && resp.status().is_success()
                            && let Ok(bytes) = resp.bytes().await
                        {
                            emit(BackendEvent::FileFetched {
                                url,
                                bytes: bytes.to_vec(),
                            });
                        }
                    });
                }
            }

            BackendCmd::SignOut => {
                if let Some(handle) = ws_abort.take() {
                    handle.abort();
                }
                ws_out = None;
                if let Some(c) = creds.take() {
                    let _ = c.post_json::<Value>("/api/logout", json!({})).await;
                }
                emit(BackendEvent::SignedOut);
            }
        }
    }
}

fn spawn_initial_loads(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    let c1 = c.clone();
    let e1 = emit.clone();
    tokio::spawn(async move {
        match c1.get_json::<Vec<SessionRow>>("/api/sessions").await {
            Ok(rows) => e1(BackendEvent::SessionsLoaded(rows)),
            Err(e) if e == "401" => e1(BackendEvent::SignedOut),
            Err(e) => e1(BackendEvent::Error(e)),
        }
    });

    let c2 = c.clone();
    let e2 = emit.clone();
    tokio::spawn(async move {
        if let Ok(cmds) = c2.get_json::<Vec<CommandItem>>("/api/commands").await {
            e2(BackendEvent::CommandsLoaded(cmds));
        }
    });

    tokio::spawn(async move {
        if let Ok(choice) = c.get_json::<ModelChoice>("/api/model/options").await {
            emit(BackendEvent::DefaultModelLoaded(choice));
        }
    });
}

async fn run_ws_loop(
    creds: std::sync::Arc<SessionCreds>,
    mut out_rx: mpsc::UnboundedReceiver<String>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    let mut backoff_ms: u64 = 1000;
    let mut last_watch: Option<String> = None;

    loop {
        while let Ok(msg) = out_rx.try_recv() {
            last_watch = Some(msg);
        }

        let ws_url = if let Some(rest) = creds.origin.strip_prefix("https://") {
            format!("wss://{rest}/ws")
        } else if let Some(rest) = creds.origin.strip_prefix("http://") {
            format!("ws://{rest}/ws")
        } else {
            format!("wss://{}/ws", creds.origin)
        };

        let mut req = match ws_url.into_client_request() {
            Ok(r) => r,
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                continue;
            }
        };
        if let Ok(val) = HeaderValue::from_str(&creds.origin) {
            req.headers_mut().insert("Origin", val);
        }
        req.headers_mut()
            .insert("User-Agent", HeaderValue::from_static(UA));
        if let Some(ref c) = creds.cookie
            && let Ok(val) = HeaderValue::from_str(c)
        {
            req.headers_mut().insert("Cookie", val);
        }

        match tokio_tungstenite::connect_async(req).await {
            Ok((ws_stream, _)) => {
                backoff_ms = 1000;
                emit(BackendEvent::WsLinked(true));
                let (mut sink, mut stream) = ws_stream.split();
                if let Some(ref msg) = last_watch {
                    let _ = sink.send(WsMessage::Text(msg.clone().into())).await;
                }

                let mut revoked = false;
                loop {
                    tokio::select! {
                        Some(msg) = out_rx.recv() => {
                            last_watch = Some(msg.clone());
                            if sink.send(WsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                        frame = stream.next() => {
                            match frame {
                                Some(Ok(WsMessage::Text(text))) => {
                                    handle_ws_frame(&text, &emit);
                                }
                                Some(Ok(WsMessage::Close(close))) => {
                                    if close.as_ref().is_some_and(|c| u16::from(c.code) == 1008) {
                                        revoked = true;
                                    }
                                    break;
                                }
                                Some(Ok(WsMessage::Ping(p))) => {
                                    let _ = sink.send(WsMessage::Pong(p)).await;
                                }
                                Some(Ok(_)) => {}
                                Some(Err(_)) | None => break,
                            }
                        }
                    }
                }
                emit(BackendEvent::WsLinked(false));
                if revoked {
                    emit(BackendEvent::SignedOut);
                    return;
                }
            }
            Err(_) => {
                emit(BackendEvent::WsLinked(false));
            }
        }

        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
        backoff_ms = (backoff_ms * 2).min(15_000);
    }
}

fn handle_ws_frame(raw: &str, emit: &std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>) {
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let kind = v.get("kind").and_then(|k| k.as_str()).unwrap_or("");
    match kind {
        "hub.connected" => {
            let build = v
                .get("hermes")
                .and_then(|h| serde_json::from_value::<AgentBuild>(h.clone()).ok());
            emit(BackendEvent::HubConnected(build));
        }
        "hub.disconnected" => emit(BackendEvent::HubDisconnected),
        "agent.build" => {
            if let Some(build) = v
                .get("hermes")
                .and_then(|h| serde_json::from_value::<AgentBuild>(h.clone()).ok())
            {
                emit(BackendEvent::AgentBuild(build));
            }
        }
        "sessions.changed" => {
            // The UI triggers a RefreshSessions command on receipt or we signal via status.
            emit(BackendEvent::StatusChanged {
                session: String::new(),
                status: None,
                unread: false,
            });
        }
        "status" => {
            let session = v
                .get("session")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            let status = v.get("status").and_then(|s| s.as_str()).map(str::to_owned);
            let unread = v.get("unread").and_then(|b| b.as_bool()).unwrap_or(false);
            if !session.is_empty() {
                emit(BackendEvent::StatusChanged {
                    session,
                    status,
                    unread,
                });
            }
        }
        "request" => {
            let session = v
                .get("session")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            if let Some(req) = v
                .get("request")
                .and_then(|r| serde_json::from_value::<PortalRequest>(r.clone()).ok())
            {
                emit(BackendEvent::RequestAdded {
                    session,
                    request: req,
                });
            }
        }
        "request.closed" => {
            let session = v
                .get("session")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            let id = v
                .get("id")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            emit(BackendEvent::RequestClosed { session, id });
        }
        "alert" => {
            let session = v.get("session").and_then(|s| s.as_str()).map(str::to_owned);
            let title = v
                .get("title")
                .and_then(|s| s.as_str())
                .unwrap_or("Nako")
                .to_owned();
            let body = v
                .get("body")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            emit(BackendEvent::Alert {
                session,
                title,
                body,
            });
        }
        "session.moved" => {
            let from = v
                .get("from")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            let to = v
                .get("to")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            if !from.is_empty() && !to.is_empty() {
                emit(BackendEvent::SessionMoved { from, to });
            }
        }
        "event" => {
            let session = v
                .get("session")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_owned();
            let ev_type = v.get("type").and_then(|s| s.as_str()).unwrap_or("");
            let p = v.get("payload").cloned().unwrap_or(Value::Null);
            match ev_type {
                "message.start" => emit(BackendEvent::TurnStarted { session }),
                "gateway.message" => {
                    let message = LiveMessage {
                        id: p
                            .get("id")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_owned(),
                        text: p
                            .get("text")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_owned(),
                        after: None,
                    };
                    emit(BackendEvent::LiveMessageUpdate { session, message });
                }
                "tool" => {
                    let state = match p.get("state").and_then(|s| s.as_str()).unwrap_or("done") {
                        "running" => "running",
                        "failed" => "failed",
                        _ => "done",
                    };
                    let tool = LiveTool {
                        id: p
                            .get("id")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_owned(),
                        name: p
                            .get("name")
                            .and_then(|s| s.as_str())
                            .unwrap_or("tool")
                            .to_owned(),
                        context: p
                            .get("context")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_owned(),
                        state: state.to_owned(),
                    };
                    emit(BackendEvent::LiveToolUpdate { session, tool });
                }
                "message.queued" => {
                    if let Ok(item) = serde_json::from_value::<QueuedMessage>(p)
                        && !item.id.is_empty()
                    {
                        emit(BackendEvent::MessageQueued { session, item });
                    }
                }
                "message.steered" => {
                    let id = p
                        .get("id")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_owned();
                    emit(BackendEvent::MessageSteered { session, id });
                }
                "turn.synced" => {
                    let live = p
                        .get("live")
                        .and_then(|l| serde_json::from_value::<Live>(l.clone()).ok());
                    let queued = p
                        .get("queued")
                        .and_then(|q| serde_json::from_value::<Vec<QueuedMessage>>(q.clone()).ok())
                        .unwrap_or_default();
                    emit(BackendEvent::TurnSynced {
                        session,
                        live,
                        queued,
                    });
                }
                "message.complete" => emit(BackendEvent::TurnCompleted { session }),
                "session.title" => {
                    if let Some(title) = p.get("title").and_then(|s| s.as_str()) {
                        emit(BackendEvent::SessionTitleChanged {
                            session,
                            title: title.to_owned(),
                        });
                    }
                }
                "error" => {
                    let msg = p
                        .get("message")
                        .and_then(|s| s.as_str())
                        .unwrap_or("Something went wrong")
                        .to_owned();
                    emit(BackendEvent::Error(msg));
                }
                _ => {}
            }
        }
        _ => {}
    }
}

pub fn encode_seg(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

pub fn file_api_url(session: &str, path: &str, row_id: Option<i64>) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    ser.append_pair("session", session);
    ser.append_pair("path", path);
    if let Some(row) = row_id {
        ser.append_pair("row", &row.to_string());
    }
    format!("/api/file?{}", ser.finish())
}
