use crate::{
    protocol::*,
    publish::Published,
    state::{apply_external, SharedStore},
};
use futures_util::{Sink, SinkExt, StreamExt};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};
use tokio::{
    net::TcpStream,
    sync::watch,
    time::{timeout, Duration},
};
use tokio_tungstenite::{
    accept_hdr_async_with_config,
    tungstenite::{
        handshake::server::{Request, Response},
        protocol::WebSocketConfig,
        Error, Message,
    },
};

// Tungstenite's handshake callback requires its unboxed HTTP ErrorResponse.
#[allow(clippy::result_large_err)]
pub async fn serve(
    stream: TcpStream,
    store: SharedStore,
    mut snapshots: watch::Receiver<Arc<Published>>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let route = Arc::new(AtomicU8::new(0));
    let selected = route.clone();
    let config = WebSocketConfig::default()
        .max_message_size(Some(8 * 1024 * 1024))
        .max_frame_size(Some(8 * 1024 * 1024));
    let ws = timeout(
        Duration::from_secs(5),
        accept_hdr_async_with_config(
            stream,
            move |req: &Request, response: Response| match req.uri().path() {
                "/stream" => {
                    selected.store(1, Ordering::Relaxed);
                    Ok(response)
                }
                "/ingest" => {
                    selected.store(2, Ordering::Relaxed);
                    Ok(response)
                }
                _ => Err(tokio_tungstenite::tungstenite::http::Response::builder()
                    .status(404)
                    .body(Some("use /stream or /ingest".into()))
                    .unwrap()),
            },
            Some(config),
        ),
    )
    .await??;
    let is_ingest = route.load(Ordering::Relaxed) == 2;
    let (mut sink, mut input) = ws.split();
    let mut published_seq = PublishedSeq::default();
    if !is_ingest {
        let initial = snapshots.borrow_and_update().clone();
        send_publication(&mut sink, &initial, &mut published_seq).await?;
    }
    loop {
        let reply = tokio::select! {
            changed = snapshots.changed(), if !is_ingest => {
                if changed.is_err() { break; }
                let latest = snapshots.borrow_and_update().clone();
                send_publication(&mut sink, &latest, &mut published_seq).await?;
                None
            }
            message = input.next() => {
                let Some(message) = message else { break; };
                match message? {
                    Message::Text(text) => {
                        let result = serde_json::from_str::<ClientMessage>(&text);
                        let body = match result {
                            Ok(ClientMessage::Heartbeat { client_time_ms }) => serde_json::json!({"type":"heartbeat", "client_time_ms":client_time_ms, "server_time_ms":now_ms()}),
                            Ok(ClientMessage::Control { version, mock_enabled }) if !is_ingest && version == VERSION => {
                                store.write().await.snapshot.mock_enabled = mock_enabled;
                                serde_json::json!({"type":"ack", "mock_enabled":mock_enabled})
                            }
                            Ok(ClientMessage::Update(update)) if is_ingest => {
                                match apply_external(&store, *update).await {
                                    Ok(seq) => serde_json::json!({"type":"ack", "seq":seq}),
                                    Err(error) => serde_json::json!({"type":"error", "message":error}),
                                }
                            }
                            Ok(ClientMessage::ChaseFrame { version: VERSION, frame }) if is_ingest => {
                                match crate::chase::apply_external(&store, *frame).await {
                                    Ok(seq) => serde_json::json!({"type":"ack", "chase_seq":seq}),
                                    Err(error) => serde_json::json!({"type":"error", "message":error}),
                                }
                            }
                            Ok(_) => serde_json::json!({"type":"error", "message":"message not allowed on this endpoint or wrong version"}),
                            Err(error) => serde_json::json!({"type":"error", "message":error.to_string()}),
                        };
                        Some(Message::Text(body.to_string().into()))
                    }
                    Message::Ping(payload) => Some(Message::Pong(payload)),
                    Message::Close(_) => break,
                    Message::Binary(_) => Some(Message::Text(r#"{"type":"error","message":"binary frames reserved; use JSON v1"}"#.into())),
                    _ => None,
                }
            }
        };
        if let Some(reply) = reply {
            // A slow consumer gets at most the latest snapshot, and is disconnected
            // if its socket cannot make progress. No unbounded per-client queue.
            timeout(Duration::from_secs(2), sink.send(reply)).await??;
        }
    }
    Ok(())
}

#[derive(Default)]
struct PublishedSeq {
    sensor: u64,
    chase: u64,
}

async fn send_publication(
    sink: &mut (impl Sink<Message, Error = Error> + Unpin),
    published: &Published,
    last: &mut PublishedSeq,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    timeout(Duration::from_secs(2), async {
        sink.send(Message::Text(published.snapshot.clone())).await?;
        if let Some(chase) = &published.chase {
            if chase.seq > last.chase {
                sink.send(Message::Text(chase.text.clone())).await?;
                last.chase = chase.seq;
            }
        }
        let previous = last.sensor;
        for frame in &published.sensor_frames {
            if frame.seq > previous {
                sink.send(Message::Text(frame.text.clone())).await?;
                last.sensor = last.sensor.max(frame.seq);
            }
        }
        Ok::<_, Error>(())
    })
    .await??;
    Ok(())
}
