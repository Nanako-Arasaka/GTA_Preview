use crate::protocol::*;
use crate::sensors::{SensorConfig, SensorFrame, SensorSpec};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::RwLock;

pub type SharedStore = Arc<RwLock<Store>>;
pub struct Store {
    pub snapshot: Snapshot,
    pub sensor_frames: BTreeMap<String, (u64, Arc<SensorFrame>)>,
    pub chase_frame: Option<Arc<crate::chase::ChasePacket>>,
    chase_seq: u64,
}
impl Store {
    pub fn new(mock_enabled: bool, slots: Vec<SensorSpec>) -> Self {
        Self {
            snapshot: Snapshot {
                r#type: "snapshot",
                version: VERSION,
                seq: 0,
                sent_at_ms: now_ms(),
                received_at_ms: 0,
                source_timestamp_ms: 0,
                source: "idle",
                mock_enabled,
                revisions: Revisions::default(),
                state: SceneState::default(),
                sensors: SensorConfig {
                    revision: 1,
                    epoch: 0,
                    slots: Arc::new(slots),
                },
            },
            sensor_frames: BTreeMap::new(),
            chase_frame: None,
            chase_seq: 0,
        }
    }
    pub fn set_sensor_config(&mut self, slots: Vec<SensorSpec>) -> bool {
        let s = &mut self.snapshot;
        if s.sensors.slots.as_ref() == &slots {
            return false;
        }
        s.seq += 1;
        s.sensors.revision += 1;
        s.sensors.epoch = s.seq;
        s.sensors.slots = Arc::new(slots);
        self.sensor_frames.clear();
        self.clear_sensor_bound_chase();
        true
    }
    pub fn apply(&mut self, update: Update, source: &'static str) {
        let reset_sensors = self.snapshot.source != source
            || update
                .sensor_frames
                .as_ref()
                .is_some_and(|batch| batch.frames.is_empty());
        if reset_sensors {
            self.sensor_frames.clear();
            self.clear_sensor_bound_chase();
        }
        let s = &mut self.snapshot;
        s.seq += 1;
        s.received_at_ms = now_ms();
        s.source_timestamp_ms = update.timestamp_ms;
        if reset_sensors {
            s.sensors.epoch = s.seq;
        }
        if let Some(batch) = update.sensor_frames {
            for frame in batch.frames {
                self.sensor_frames
                    .insert(frame.sensor_id.clone(), (s.seq, Arc::new(frame)));
            }
        }
        // A new pose without joints is a standing frame. Layer-only updates
        // leave the current articulation intact within the same source.
        if update.joints.is_some() || update.pose.is_some() || s.source != source {
            s.state.joints = update.joints;
        }
        s.source = source;
        if let Some(v) = update.pose {
            s.state.pose = v;
        }
        if let Some(v) = update.status {
            s.state.status = v;
        }
        if let Some(v) = update.point_cloud {
            s.state.point_cloud = v;
            s.revisions.point_cloud = s.seq;
        }
        if let Some(v) = update.mesh {
            s.state.mesh = v;
            s.revisions.mesh = s.seq;
        }
        if let Some(v) = update.path {
            s.state.path = v;
            s.revisions.path = s.seq;
        }
        if let Some(v) = update.markers {
            s.state.markers = v;
            s.revisions.markers = s.seq;
        }
    }

    fn clear_sensor_bound_chase(&mut self) {
        if self
            .chase_frame
            .as_ref()
            .is_some_and(|p| p.frame.sensor_epoch.is_some())
        {
            self.chase_frame = None;
        }
    }

    pub fn set_chase_frame(
        &mut self,
        frame: crate::chase::ChaseFrame,
    ) -> Result<u64, &'static str> {
        use crate::chase::{ChasePacket, ChaseSource};
        if frame
            .sensor_epoch
            .is_some_and(|epoch| epoch != self.snapshot.sensors.epoch)
        {
            return Err("chase sensor epoch mismatch");
        }
        if frame.source == ChaseSource::Model
            && self.chase_frame.as_ref().is_some_and(|p| {
                p.frame.source == ChaseSource::Model
                    && p.frame.capture_timestamp_ms >= frame.capture_timestamp_ms
            })
        {
            return Err("chase capture timestamp did not advance");
        }
        self.chase_seq += 1;
        self.chase_frame = Some(Arc::new(ChasePacket {
            r#type: "chase_frame",
            version: VERSION,
            seq: self.chase_seq,
            received_at_ms: now_ms(),
            frame,
        }));
        Ok(self.chase_seq)
    }
}

pub async fn apply_external(store: &SharedStore, update: Update) -> Result<u64, &'static str> {
    update.validate()?;
    if let Some(batch) = &update.sensor_frames {
        let config = store.read().await.snapshot.sensors.clone();
        batch.validate(&config)?;
    }
    let mut store = store.write().await;
    if update
        .sensor_frames
        .as_ref()
        .is_some_and(|batch| batch.config_revision != store.snapshot.sensors.revision)
    {
        return Err("sensor config revision mismatch");
    }
    store.snapshot.mock_enabled = false;
    store.apply(update, "external");
    Ok(store.snapshot.seq)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_updates_keep_cached_geometry_and_can_clear_layers() {
        let mut store = Store::new(true, vec![]);
        store.apply(
            Update {
                version: VERSION,
                path: Some(vec![[1.0, 2.0, 3.0]]),
                ..Update::default()
            },
            "external",
        );
        let revision = store.snapshot.revisions.path;
        store.apply(
            Update {
                version: VERSION,
                pose: Some(Pose {
                    position: [1.0, 0.0, 0.0],
                    orientation: [0.0, 0.0, 0.0, 1.0],
                }),
                ..Update::default()
            },
            "external",
        );
        assert_eq!(store.snapshot.state.path.len(), 1);
        assert_eq!(store.snapshot.revisions.path, revision);
        store.apply(
            Update {
                version: VERSION,
                path: Some(vec![]),
                ..Update::default()
            },
            "external",
        );
        assert!(store.snapshot.state.path.is_empty());
    }
    #[test]
    fn rejects_invalid_geometry_and_pose() {
        let mut update = Update {
            version: VERSION,
            mesh: Some(Mesh {
                vertices: vec![],
                indices: vec![0, 1, 2],
            }),
            ..Update::default()
        };
        assert!(update.validate().is_err());
        update.mesh = None;
        update.pose = Some(Pose {
            position: [0.0; 3],
            orientation: [0.0; 4],
        });
        assert!(update.validate().is_err());
        update.pose = None;
        update.version = 99;
        assert!(update.validate().is_err());
    }
}
