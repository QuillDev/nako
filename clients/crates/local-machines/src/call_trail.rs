//! What this app saw during a Dive call, kept in memory until the call ends.

use nako_client_backend_types::SessionCreds;

#[cfg(not(target_arch = "wasm32"))]
mod native {
    use nako_client_contracts::MachineReportEvent;
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::time::Instant;

    const MAX: usize = 300;
    static TRAIL: Mutex<VecDeque<(Instant, String)>> = Mutex::new(VecDeque::new());

    /// Never pass keys, tickets, typed text or anything from the screen.
    pub fn note(text: impl Into<String>) {
        let mut trail = TRAIL.lock().unwrap_or_else(|e| e.into_inner());
        if trail.len() == MAX {
            trail.pop_front();
        }
        trail.push_back((Instant::now(), text.into().chars().take(160).collect()));
    }

    pub(super) fn take() -> Vec<(Instant, String)> {
        std::mem::take(&mut *TRAIL.lock().unwrap_or_else(|e| e.into_inner())).into()
    }

    pub(super) fn events(trail: &[(Instant, String)]) -> Vec<MachineReportEvent> {
        trail
            .iter()
            .map(|(at, text)| MachineReportEvent {
                ago: at.elapsed().as_millis().try_into().unwrap_or(u32::MAX),
                text: text.clone(),
            })
            .collect()
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use native::note;

#[cfg(target_arch = "wasm32")]
pub fn note(_: impl Into<String>) {}

/// The error and its causes, without the address.
pub fn cause(error: reqwest::Error) -> String {
    let error = error.without_url();
    let mut text = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(inner) = source {
        text = format!("{text}: {inner}");
        source = inner.source();
    }
    text
}

/// Sends the trail to the server, which keeps it only while the owner saves call logs.
/// A lost connection may be why the call ended, so keep trying for a few minutes.
#[cfg(not(target_arch = "wasm32"))]
pub async fn report(creds: &SessionCreds, machine: &str, ticket: String, version: &str, reason: String) {
    let trail = native::take();
    for wait in [0, 2, 5, 10, 20, 40, 60] {
        tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
        let body = nako_client_contracts::MachineReport {
            ticket: ticket.clone(),
            version: version.to_owned(),
            reason: reason.clone(),
            events: native::events(&trail),
        };
        match creds.execute(nako_client_api::report_machine(machine, body), Some(5)).await {
            Err((0 | 500.., _)) => {}
            _ => return,
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub async fn report(_: &SessionCreds, _: &str, _: String, _: &str, _: String) {}
