use crate::local_driver;
use nako_client_api as api;
use nako_client_backend_types::SessionCreds;
use nako_client_contracts::{MachineControl, MachinePublish, MachineReceipt};
use futures_util::{SinkExt, StreamExt, TryStreamExt, stream};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::time::{Instant, sleep_until, timeout};
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, protocol::WebSocketConfig,
    protocol::frame::coding::CloseCode,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async_with_config};

const TIMEOUT: Duration = Duration::from_secs(4);
const FRAME: Duration = Duration::from_millis(50);
const MAX_CONTROL: usize = 128 * 1024;
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub type Publisher = stream::BoxStream<'static, Result<Event, ()>>;

pub enum Event {
    Accepted,
    Cancel,
    Closed,
}

// This stream and the driver live inside the grant, not in spawned tasks.
// Dropping it cancels capture, drops the socket and releases any held keys.
pub fn publish(creds: Arc<SessionCreds>, id: String, auth: MachinePublish) -> Publisher {
    stream::once(async move {
        let socket = timeout(TIMEOUT, connect(&creds, &id, auth))
            .await
            .map_err(|_| ())??;
        Ok(stream::try_unfold(
            Live::new(socket),
            |mut live| async move {
                let event = live.next().await?;
                Ok(Some((event, live)))
            },
        ))
    })
    .try_flatten()
    .boxed()
}

async fn connect(c: &SessionCreds, id: &str, auth: MachinePublish) -> Result<Socket, ()> {
    let url = c.socket_url(api::publish_machine(id).path());
    let mut req = url.into_client_request().map_err(|_| ())?;
    req.headers_mut()
        .extend(SessionCreds::headers(&c.origin, c.cookie.as_deref()));
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_CONTROL))
        .max_frame_size(Some(MAX_CONTROL));
    let (mut socket, _) = connect_async_with_config(req, Some(config), true)
        .await
        .map_err(|_| ())?;
    let auth = serde_json::to_string(&auth).map_err(|_| ())?;
    socket.send(Message::text(auth)).await.map_err(|_| ())?;
    Ok(socket)
}

struct Live {
    socket: Socket,
    input: local_driver::Input,
    sequence: Option<u32>,
    cancel: Option<u32>,
    next_frame: Instant,
}

impl Live {
    fn new(socket: Socket) -> Self {
        Self {
            socket,
            input: Default::default(),
            sequence: None,
            cancel: None,
            next_frame: Instant::now(),
        }
    }

    async fn send(&mut self, message: Message) -> Result<(), ()> {
        timeout(TIMEOUT, self.socket.send(message))
            .await
            .map_err(|_| ())?
            .map_err(|_| ())
    }

    async fn receipt(&mut self, sequence: u32, ok: bool) -> Result<(), ()> {
        let receipt = serde_json::to_string(&MachineReceipt { sequence, ok }).map_err(|_| ())?;
        self.send(Message::text(receipt)).await
    }

    async fn next(&mut self) -> Result<Event, ()> {
        // Yield Cancel before acknowledging it. The owner must have dropped
        // the old job before the server allows manual takeover.
        if let Some(sequence) = self.cancel.take() {
            self.receipt(sequence, true).await?;
        }
        loop {
            let deadline = self.next_frame;
            let capture = async move {
                sleep_until(deadline).await;
                let start = Instant::now();
                let frame = local_driver::frame().await.map_err(|_| ())?;
                Ok::<_, ()>((start + FRAME, frame))
            };
            tokio::pin!(capture);
            loop {
                let msg = tokio::select! {
                    biased;
                    incoming = self.socket.next() => incoming.ok_or(())?.map_err(|_| ())?,
                    _ = sleep_until(deadline + TIMEOUT) => return Err(()),
                    result = &mut capture, if self.sequence.is_some() => {
                        let (next, bytes) = result?;
                        if bytes.is_empty() || bytes.len() > 3 * 1024 * 1024 || !local_driver::unlocked() {
                            return Err(());
                        }
                        self.send(Message::binary(bytes)).await?;
                        self.next_frame = next.max(Instant::now());
                        tokio::task::yield_now().await;
                        break;
                    }
                };
                let text = match msg {
                    Message::Close(Some(frame)) if frame.code == CloseCode::Normal => {
                        return Ok(Event::Closed);
                    }
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Text(text) => text,
                    _ => return Err(()),
                };
                let MachineControl { sequence, events } =
                    serde_json::from_str(&text).map_err(|_| ())?;
                let previous = self.sequence.replace(sequence);
                match previous {
                    None if sequence == 0 && events.is_empty() => {
                        self.next_frame = Instant::now();
                        return Ok(Event::Accepted);
                    }
                    Some(last) if sequence > last => {}
                    _ => return Err(()),
                }
                if events.is_empty() {
                    self.input = Default::default();
                    self.cancel = Some(sequence);
                    return Ok(Event::Cancel);
                }
                let ok = self.input.apply(events).is_ok();
                self.receipt(sequence, ok).await?;
                tokio::task::yield_now().await;
            }
        }
    }
}
