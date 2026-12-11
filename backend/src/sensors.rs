use crate::{
    protocol::{valid_point, Pose, Vec3},
    state::SharedStore,
};
use base64::{prelude::BASE64_STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, path::PathBuf, sync::Arc, time::Duration};

pub const MAX_SENSORS: usize = 8;
const MAX_LIDAR_POINTS: usize = 20_000;
pub const DEFAULT_CONFIG: &str = include_str!("../../protocol/examples/sensors.json");

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SensorSpec {
    pub sensor_id: String,
    /// Active transform from sensor-local FLU to base_link FLU.
    pub extrinsics: Pose,
    pub model: SensorModel,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SensorModel {
    Rgb(CameraModel),
    Rgbd(CameraModel),
    Lidar(LidarModel),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CameraModel {
    pub intrinsics: Intrinsics,
    pub near_m: f32,
    pub far_m: f32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Intrinsics {
    pub width: u32,
    pub height: u32,
    pub fx: f32,
    pub fy: f32,
    pub cx: f32,
    pub cy: f32,
}

impl Intrinsics {
    pub fn pixel_count(&self) -> usize {
        (self.width * self.height) as usize
    }

    /// Rectified optical pixel -> sensor FLU ray with unit forward component.
    pub fn ray(&self, u: u32, v: u32) -> Vec3 {
        [
            1.0,
            (self.cx - u as f32) / self.fx,
            (self.cy - v as f32) / self.fy,
        ]
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LidarModel {
    pub azimuth_deg: [f32; 2],
    pub elevation_deg: [f32; 2],
    pub near_m: f32,
    pub far_m: f32,
}

#[derive(Clone, Debug, Serialize)]
pub struct SensorConfig {
    pub revision: u64,
    /// Changes when the displayed frames must be discarded.
    pub epoch: u64,
    pub slots: Arc<Vec<SensorSpec>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SensorBatch {
    pub config_revision: u64,
    pub frames: Vec<SensorFrame>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SensorFrame {
    pub sensor_id: String,
    pub timestamp_ms: u64,
    /// base_link -> world FLU at capture, independent from the live pose.
    pub base_pose: Pose,
    pub data: SensorData,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SensorData {
    Rgb {
        rgb8_b64: String,
    },
    Rgbd {
        depth_u16le_b64: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        rgb8_b64: Option<String>,
    },
    Lidar {
        points: Vec<Vec3>,
    },
}

impl SensorBatch {
    pub fn validate(&self, config: &SensorConfig) -> Result<(), &'static str> {
        if self.config_revision != config.revision {
            return Err("sensor config revision mismatch");
        }
        if self.frames.len() > config.slots.len() {
            return Err("too many sensor frames");
        }
        let mut seen = HashSet::new();
        for frame in &self.frames {
            let spec = config
                .slots
                .iter()
                .find(|slot| slot.sensor_id == frame.sensor_id)
                .ok_or("unknown sensor_id")?;
            if !seen.insert(&frame.sensor_id) || !frame.base_pose.is_valid() {
                return Err("duplicate sensor_id or invalid capture pose");
            }
            let matches_image = |encoded: &str, bytes: usize| {
                encoded.len() == bytes.div_ceil(3) * 4
                    && BASE64_STANDARD
                        .decode(encoded)
                        .is_ok_and(|raw| raw.len() == bytes)
            };
            let valid = match (&spec.model, &frame.data) {
                (SensorModel::Rgb(camera), SensorData::Rgb { rgb8_b64 }) => {
                    matches_image(rgb8_b64, camera.intrinsics.pixel_count() * 3)
                }
                (
                    SensorModel::Rgbd(camera),
                    SensorData::Rgbd {
                        depth_u16le_b64,
                        rgb8_b64,
                    },
                ) => {
                    let pixels = camera.intrinsics.pixel_count();
                    matches_image(depth_u16le_b64, pixels * 2)
                        && rgb8_b64
                            .as_ref()
                            .is_none_or(|rgb| matches_image(rgb, pixels * 3))
                }
                (SensorModel::Lidar(_), SensorData::Lidar { points }) => {
                    points.len() <= MAX_LIDAR_POINTS && points.iter().all(valid_point)
                }
                _ => false,
            };
            if !valid {
                return Err("sensor payload does not match type, dimensions or limits");
            }
        }
        Ok(())
    }
}

pub fn parse_config(contents: &str) -> Result<Vec<SensorSpec>, String> {
    let slots: Vec<SensorSpec> = serde_json::from_str(contents).map_err(|err| err.to_string())?;
    if slots.len() > MAX_SENSORS {
        return Err(format!("sensor config allows at most {MAX_SENSORS} slots"));
    }
    let mut ids = HashSet::new();
    for slot in &slots {
        let id = &slot.sensor_id;
        if id.is_empty()
            || id.len() > 64
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            || !ids.insert(id)
        {
            return Err(format!("invalid or duplicate sensor_id {id:?}"));
        }
        if !slot.extrinsics.is_valid() {
            return Err(format!("invalid extrinsics for {id}"));
        }
        let valid_range = |near, far| (0.01..=60.0).contains(&near) && far > near && far <= 60.0;
        let valid = match &slot.model {
            SensorModel::Rgb(camera) | SensorModel::Rgbd(camera) => {
                let i = &camera.intrinsics;
                (1..=640).contains(&i.width)
                    && (1..=480).contains(&i.height)
                    && (1.0..=10_000.0).contains(&i.fx)
                    && (1.0..=10_000.0).contains(&i.fy)
                    && (-0.5..=i.width as f32 - 0.5).contains(&i.cx)
                    && (-0.5..=i.height as f32 - 0.5).contains(&i.cy)
                    && valid_range(camera.near_m, camera.far_m)
            }
            SensorModel::Lidar(lidar) => {
                let angles = |[start, end]: [f32; 2], limit: f32| {
                    start >= -limit && end <= limit && start < end
                };
                angles(lidar.azimuth_deg, 180.0_f32)
                    && angles(lidar.elevation_deg, 90.0)
                    && valid_range(lidar.near_m, lidar.far_m)
            }
        };
        if !valid {
            return Err(format!("invalid intrinsics, FOV or range for {id}"));
        }
    }
    Ok(slots)
}

pub async fn watch_config(path: PathBuf, initial: String, store: SharedStore) {
    let mut last = Ok(initial);
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let current = tokio::fs::read_to_string(&path)
            .await
            .map_err(|err| err.to_string());
        if current == last {
            continue;
        }
        let result = current
            .as_ref()
            .map_err(Clone::clone)
            .and_then(|contents| parse_config(contents));
        match result {
            Ok(slots) => {
                if store.write().await.set_sensor_config(slots) {
                    println!("Reloaded sensor config {}", path.display());
                }
            }
            Err(err) => eprintln!("Keeping last sensor config ({}): {err}", path.display()),
        }
        last = current;
    }
}
