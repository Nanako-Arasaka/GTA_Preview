use crate::{
    protocol::{now_ms, Snapshot, VERSION},
    sensors::SensorFrame,
    state::SharedStore,
};
use serde::Serialize;
use std::sync::Arc;
use tokio::{
    sync::watch,
    time::{interval, Duration, MissedTickBehavior},
};
use tokio_tungstenite::tungstenite::Utf8Bytes;

#[derive(Clone)]
pub struct Published {
    pub snapshot: Utf8Bytes,
    pub sensor_frames: Vec<PublishedFrame>,
    pub chase: Option<PublishedChase>,
}
#[derive(Clone)]
pub struct PublishedChase {
    pub seq: u64,
    pub text: Utf8Bytes,
}
#[derive(Clone)]
pub struct PublishedFrame {
    pub sensor_id: String,
    pub seq: u64,
    pub text: Utf8Bytes,
}

#[derive(Serialize)]
struct FrameEnvelope<'a> {
    r#type: &'static str,
    version: u32,
    seq: u64,
    epoch: u64,
    frame: &'a SensorFrame,
}

impl Published {
    pub fn initial(snapshot: &Snapshot) -> Result<Self, serde_json::Error> {
        Ok(Self {
            snapshot: serde_json::to_string(snapshot)?.into(),
            sensor_frames: vec![],
            chase: None,
        })
    }

    async fn next(&self, store: &SharedStore) -> Result<Self, serde_json::Error> {
        let (mut snapshot, frames, chase) = {
            let store = store.read().await;
            (
                store.snapshot.clone(),
                store.sensor_frames.values().cloned().collect::<Vec<_>>(),
                store.chase_frame.clone(),
            )
        };
        snapshot.sent_at_ms = now_ms();
        let mut next = Self::initial(&snapshot)?;
        for (seq, frame) in frames {
            if let Some(cached) = self
                .sensor_frames
                .iter()
                .find(|cached| cached.seq == seq && cached.sensor_id == frame.sensor_id)
            {
                next.sensor_frames.push(cached.clone());
                continue;
            }
            let envelope = FrameEnvelope {
                r#type: "sensor_frame",
                version: VERSION,
                seq,
                epoch: snapshot.sensors.epoch,
                frame: &frame,
            };
            next.sensor_frames.push(PublishedFrame {
                sensor_id: frame.sensor_id.clone(),
                seq,
                text: serde_json::to_string(&envelope)?.into(),
            });
        }
        if let Some(chase) = chase {
            next.chase = Some(match &self.chase {
                Some(previous) if previous.seq == chase.seq => previous.clone(),
                _ => PublishedChase {
                    seq: chase.seq,
                    text: serde_json::to_string(&*chase)?.into(),
                },
            });
        }
        Ok(next)
    }
}

pub async fn run(store: SharedStore, hz: f64, tx: watch::Sender<Arc<Published>>) {
    let mut current = tx.borrow().clone();
    let mut tick = interval(Duration::from_secs_f64(1.0 / hz));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        if let Ok(next) = current.next(&store).await {
            current = Arc::new(next);
            tx.send_replace(current.clone());
        }
    }
}
