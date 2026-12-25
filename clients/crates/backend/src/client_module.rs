//! Installs the part of a module that runs on this computer, and runs it. See "On your computers" in docs/modules.md.

use nako_client_api as api;
use nako_client_backend_types::{BackendEvent, ClientModuleEvent, ClientStart, SessionCreds};
use nako_client_config::AppConfig;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

type Emit = Arc<dyn Fn(BackendEvent) + Send + Sync>;

/// Runs the program until `stop` is dropped or it closes.
pub async fn run(creds: Arc<SessionCreds>, start: ClientStart, mut stop: oneshot::Receiver<()>, said: mpsc::UnboundedReceiver<String>, emit: Emit) {
    let name = start.name.clone();
    let tell = move |event| emit(BackendEvent::ClientModule { name: name.clone(), event });
    let ready = tokio::select! {
        _ = &mut stop => return,
        ready = install(&creds, &start) => ready,
    };
    let result = match ready {
        Ok(folder) => serve(&folder, &start, stop, said, &tell).await,
        Err(error) => Err(error),
    };
    if let Err(error) = result {
        tell(ClientModuleEvent::Ended(error));
    }
}

/// A plain name, so nothing the server sends leads out of the module's folder.
fn is_plain(name: &str) -> bool {
    !name.starts_with('.') && !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn unsaved(e: std::io::Error) -> String {
    format!("Couldn't save it here: {e}")
}

async fn install(creds: &SessionCreds, start: &ClientStart) -> Result<PathBuf, String> {
    let safe = url::Url::parse(&creds.origin).is_ok_and(|url| {
        url.scheme() == "https" || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost")))
    });
    if !safe {
        return Err("Programs are only installed over https.".into());
    }
    let files: Vec<&String> = start.files.iter().chain([&start.program]).collect();
    if !is_plain(&start.name) || !files.iter().all(|file| is_plain(file)) {
        return Err("The server named a file that can't be used.".into());
    }
    let folder = AppConfig::path()
        .and_then(|path| Some(path.parent()?.join("modules").join(&start.name)))
        .ok_or("There is no folder to keep it in.")?;
    tokio::fs::create_dir_all(&folder).await.map_err(unsaved)?;
    for file in files {
        fetch(creds, &start.name, file, &folder.join(file)).await?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::Permissions::from_mode(0o700);
        tokio::fs::set_permissions(folder.join(&start.program), mode).await.map_err(unsaved)?;
    }
    Ok(folder)
}

/// Downloads one file unless the saved one is still current.
async fn fetch(creds: &SessionCreds, name: &str, file: &str, path: &Path) -> Result<(), String> {
    let beside = |end: &str| path.with_file_name(format!("{file}.{end}"));
    let saved = tokio::fs::try_exists(path).await.unwrap_or(false);
    let tag = tokio::fs::read_to_string(beside("etag")).await.ok().filter(|tag| saved && !tag.is_empty());
    let mut request =
        api::get_module_file(name, file).request(&creds.http, &creds.origin)?.timeout(Duration::from_secs(600));
    if let Some(tag) = &tag {
        request = request.header("If-None-Match", tag);
    }
    let lost = "Couldn't download it. Check your connection.";
    let reply = request.send().await.map_err(|_| lost)?;
    match reply.status().as_u16() {
        304 => return Ok(()),
        200 => {}
        404 => return Err(format!("The server doesn't have {file}.")),
        status => return Err(format!("Couldn't download it (HTTP {status}).")),
    }
    let tag = reply.headers().get("etag").and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
    let bytes = reply.bytes().await.map_err(|_| lost)?;
    // A half-written file never takes the place of a good one.
    tokio::fs::write(beside("part"), &bytes).await.map_err(unsaved)?;
    tokio::fs::rename(beside("part"), path).await.map_err(unsaved)?;
    tokio::fs::write(beside("etag"), tag).await.map_err(unsaved)
}

async fn serve(
    folder: &Path,
    start: &ClientStart,
    mut stop: oneshot::Receiver<()>,
    mut said: mpsc::UnboundedReceiver<String>,
    tell: &impl Fn(ClientModuleEvent),
) -> Result<(), String> {
    let mut command = Command::new(folder.join(&start.program));
    command.arg("nako").current_dir(folder);
    if let Some((x, y)) = start.at {
        command.arg(x.to_string()).arg(y.to_string());
    }
    #[cfg(target_os = "windows")]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Couldn't start it: {e}"))?;
    // It closes when this pipe does, also when this app dies.
    let mut input = child.stdin.take().ok_or("Couldn't start it.")?;
    // On a task of its own, so a program that doesn't read can't hold up what it says.
    let writer = tokio::spawn(async move {
        while let Some(line) = said.recv().await {
            if input.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                break;
            }
        }
    });
    let mut lines = BufReader::new(child.stdout.take().ok_or("Couldn't start it.")?).lines();
    let stopped = loop {
        let line = tokio::select! {
            _ = &mut stop => break true,
            line = lines.next_line() => line,
        };
        let Ok(Some(line)) = line else { break false };
        if let Some(message) = line.strip_prefix("send ") {
            tell(ClientModuleEvent::Send(message.to_owned()));
            continue;
        }
        let words: Vec<&str> = line.split_whitespace().collect();
        match words[..] {
            ["click"] => tell(ClientModuleEvent::Clicked),
            ["at", x, y] => {
                if let (Ok(x), Ok(y)) = (x.parse(), y.parse()) {
                    tell(ClientModuleEvent::Moved(x, y));
                }
            }
            ["bye"] => break false,
            _ => {}
        }
    };
    writer.abort();
    let _ = writer.await;
    if tokio::time::timeout(Duration::from_secs(5), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
    if stopped { Ok(()) } else { Err("It closed by itself. Turn it off and on to try again.".into()) }
}
