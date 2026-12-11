use crate::{mock_sensors, state::SharedStore};
use base64::{prelude::BASE64_STANDARD, Engine};
use serde::{Deserialize, Serialize};
use tokio::time::{interval, Duration, MissedTickBehavior};

const MAX_JPEG_BYTES: usize = 512 * 1024;
const MAX_BASE64_BYTES: usize = MAX_JPEG_BYTES.div_ceil(3) * 4;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChaseSource {
    Simulation,
    Replay,
    Model,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChaseFrame {
    pub source: ChaseSource,
    pub provider: String,
    pub width: u16,
    pub height: u16,
    pub jpeg_b64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sensor_epoch: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_timestamp_ms: Option<u64>,
}

#[derive(Serialize)]
pub struct ChasePacket {
    pub r#type: &'static str,
    pub version: u32,
    pub seq: u64,
    pub received_at_ms: u64,
    pub frame: ChaseFrame,
}

impl ChaseFrame {
    fn validate(&self) -> Result<(), &'static str> {
        if self.provider.is_empty()
            || self.provider.len() > 64
            || !self
                .provider
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("invalid chase provider");
        }
        match (self.source, self.sensor_epoch, self.capture_timestamp_ms) {
            (ChaseSource::Replay, None, None) => {}
            (ChaseSource::Model | ChaseSource::Simulation, Some(epoch), Some(timestamp))
                if epoch <= MAX_SAFE_INTEGER && (1..=MAX_SAFE_INTEGER).contains(&timestamp) => {}
            _ => return Err("invalid chase source timing"),
        }
        if !(1..=1280).contains(&self.width)
            || !(1..=720).contains(&self.height)
            || self.jpeg_b64.len() > MAX_BASE64_BYTES
        {
            return Err("chase image exceeds size bounds");
        }
        let data = BASE64_STANDARD
            .decode(&self.jpeg_b64)
            .map_err(|_| "invalid chase Base64")?;
        if data.len() > MAX_JPEG_BYTES || !data.ends_with(&[0xff, 0xd9]) {
            return Err("invalid chase JPEG");
        }
        let mut decoder = jpeg_decoder::Decoder::new(data.as_slice());
        decoder.read_info().map_err(|_| "invalid chase JPEG")?;
        let info = decoder.info().ok_or("missing chase JPEG dimensions")?;
        if (info.width, info.height) != (self.width, self.height) {
            return Err("chase JPEG dimensions mismatch");
        }
        Ok(())
    }
}

pub async fn apply_external(store: &SharedStore, frame: ChaseFrame) -> Result<u64, &'static str> {
    if frame.source == ChaseSource::Simulation {
        return Err("chase simulation is reserved for the built-in fixture");
    }
    frame.validate()?;
    store.write().await.set_chase_frame(frame)
}

pub async fn run_demo(store: SharedStore) {
    let mut tick = interval(Duration::from_millis(100));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let (pose, epoch, timestamp) = {
            let store = store.read().await;
            if !simulation_visible(&store) {
                continue;
            }
            let snapshot = &store.snapshot;
            (
                snapshot.state.pose.clone(),
                snapshot.sensors.epoch,
                snapshot.source_timestamp_ms,
            )
        };
        let Ok(Ok(frame)) = tokio::task::spawn_blocking(move || {
            let width = 384;
            let height = 216;
            let rgb = mock_sensors::chase_rgb(&pose, width, height, timestamp);
            let mut jpeg = Vec::new();
            jpeg_encoder::Encoder::new(&mut jpeg, 85).encode(
                &rgb,
                width,
                height,
                jpeg_encoder::ColorType::Rgb,
            )?;
            Ok::<_, jpeg_encoder::EncodingError>(ChaseFrame {
                source: ChaseSource::Simulation,
                provider: "mock-world".into(),
                width,
                height,
                jpeg_b64: BASE64_STANDARD.encode(jpeg),
                sensor_epoch: Some(epoch),
                capture_timestamp_ms: Some(timestamp),
            })
        })
        .await
        else {
            continue;
        };
        let mut store = store.write().await;
        if simulation_visible(&store) {
            let _ = store.set_chase_frame(frame);
        }
    }
}

fn simulation_visible(store: &crate::state::Store) -> bool {
    store.snapshot.source == "mock"
        && store.snapshot.mock_enabled
        && store
            .chase_frame
            .as_ref()
            .is_none_or(|p| p.frame.source == ChaseSource::Simulation)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        protocol::{Update, VERSION},
        state::Store,
    };

    fn frame(epoch: u64, timestamp: u64) -> ChaseFrame {
        let mut data = Vec::new();
        jpeg_encoder::Encoder::new(&mut data, 80)
            .encode(
                &[200, 30, 80, 50, 80, 80],
                2,
                1,
                jpeg_encoder::ColorType::Rgb,
            )
            .unwrap();
        ChaseFrame {
            source: ChaseSource::Model,
            provider: "test-model".into(),
            width: 2,
            height: 1,
            jpeg_b64: BASE64_STANDARD.encode(data),
            sensor_epoch: Some(epoch),
            capture_timestamp_ms: Some(timestamp),
        }
    }

    #[test]
    fn validates_jpeg_metadata_and_timing() {
        let mut packet = frame(0, 100);
        assert!(packet.validate().is_ok());
        packet.width = 3;
        assert_eq!(packet.validate(), Err("chase JPEG dimensions mismatch"));
        packet.source = ChaseSource::Replay;
        assert_eq!(packet.validate(), Err("invalid chase source timing"));
        packet.sensor_epoch = None;
        packet.capture_timestamp_ms = None;
        packet.jpeg_b64 = BASE64_STANDARD.encode(b"not a JPEG");
        assert_eq!(packet.validate(), Err("invalid chase JPEG"));
    }

    #[test]
    fn rejects_old_model_results_after_source_switch_without_touching_scene_state() {
        let mut store = Store::new(true, vec![]);
        assert_eq!(store.set_chase_frame(frame(0, 100)), Ok(1));
        assert_eq!(
            store.set_chase_frame(frame(0, 99)),
            Err("chase capture timestamp did not advance")
        );
        assert_eq!(store.snapshot.seq, 0);
        assert!(store.snapshot.mock_enabled);
        store.apply(
            Update {
                version: VERSION,
                ..Update::default()
            },
            "external",
        );
        assert!(store.chase_frame.is_none());
        assert_eq!(
            store.set_chase_frame(frame(0, 101)),
            Err("chase sensor epoch mismatch")
        );
        assert_eq!(
            store.set_chase_frame(frame(store.snapshot.sensors.epoch, 101)),
            Ok(2)
        );
    }
}
