use crate::sensors::{SensorBatch, SensorConfig};
use serde::{Deserialize, Serialize};

pub const VERSION: u32 = 1;
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub type Vec3 = [f32; 3];
/// Go2 URDF joint radians, in FL/FR/RL/RR order, each hip/thigh/calf.
pub type Go2Joints = [f32; 12];
/// Right-handed FLU, quaternion [x, y, z, w], active local -> world rotation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pose {
    pub position: Vec3,
    pub orientation: [f32; 4],
}
pub fn valid_point(v: &Vec3) -> bool {
    v.iter().all(|x| x.is_finite() && x.abs() <= 1_000_000.0)
}
impl Pose {
    pub fn is_valid(&self) -> bool {
        let norm: f32 = self.orientation.iter().map(|x| x * x).sum();
        valid_point(&self.position) && norm.is_finite() && (norm - 1.0).abs() < 0.02
    }
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Status {
    pub speed_mps: f32,
    pub battery_percent: f32,
    pub mode: String,
    #[serde(default)]
    pub joints: Vec<f32>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PointCloud {
    pub points: Vec<Vec3>,
    /// Empty = default color; otherwise one RGB triple [0,1] per point.
    pub colors: Vec<Vec3>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mesh {
    pub vertices: Vec<Vec3>,
    pub indices: Vec<u32>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Marker {
    Box {
        id: String,
        pose: Pose,
        size: Vec3,
        color: Vec3,
    },
    Target {
        id: String,
        position: Vec3,
        radius: f32,
        color: Vec3,
    },
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Update {
    pub version: u32,
    pub timestamp_ms: u64,
    pub pose: Option<Pose>,
    pub status: Option<Status>,
    pub joints: Option<Go2Joints>,
    pub point_cloud: Option<PointCloud>,
    pub mesh: Option<Mesh>,
    pub path: Option<Vec<Vec3>>,
    pub markers: Option<Vec<Marker>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sensor_frames: Option<SensorBatch>,
}
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ClientMessage {
    Update(Box<Update>),
    ChaseFrame {
        version: u32,
        frame: Box<crate::chase::ChaseFrame>,
    },
    Heartbeat {
        client_time_ms: u64,
    },
    Control {
        version: u32,
        mock_enabled: bool,
    },
}
#[derive(Clone, Debug, Serialize)]
pub struct SceneState {
    pub pose: Pose,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub joints: Option<Go2Joints>,
    pub point_cloud: PointCloud,
    pub mesh: Mesh,
    pub path: Vec<Vec3>,
    pub markers: Vec<Marker>,
}
impl Default for SceneState {
    fn default() -> Self {
        Self {
            pose: Pose {
                position: [0.0, 0.0, 0.6],
                orientation: [0.0, 0.0, 0.0, 1.0],
            },
            status: Status::default(),
            joints: None,
            point_cloud: PointCloud::default(),
            mesh: Mesh::default(),
            path: vec![],
            markers: vec![],
        }
    }
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct Revisions {
    pub point_cloud: u64,
    pub mesh: u64,
    pub path: u64,
    pub markers: u64,
}
#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
    pub r#type: &'static str,
    pub version: u32,
    pub seq: u64,
    pub sent_at_ms: u64,
    pub received_at_ms: u64,
    pub source_timestamp_ms: u64,
    pub source: &'static str,
    pub mock_enabled: bool,
    pub revisions: Revisions,
    pub state: SceneState,
    pub sensors: SensorConfig,
}

impl Update {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.version != VERSION {
            return Err("unsupported protocol version");
        }
        let color = |c: &Vec3| c.iter().all(|x| x.is_finite() && (0.0..=1.0).contains(x));
        if self.pose.as_ref().is_some_and(|p| !p.is_valid()) {
            return Err("invalid pose or non-unit quaternion");
        }
        if self
            .joints
            .is_some_and(|joints| joints.iter().any(|v| !v.is_finite()))
        {
            return Err("invalid Go2 joint angles");
        }
        if let Some(s) = &self.status {
            if !s.speed_mps.is_finite()
                || !s.battery_percent.is_finite()
                || !(0.0..=100.0).contains(&s.battery_percent)
                || s.mode.len() > 128
                || s.joints.len() > 256
                || s.joints.iter().any(|v| !v.is_finite())
            {
                return Err("invalid status");
            }
        }
        if let Some(pc) = &self.point_cloud {
            if pc.points.len() > 50_000
                || !pc.points.iter().all(valid_point)
                || (!pc.colors.is_empty() && pc.colors.len() != pc.points.len())
                || !pc.colors.iter().all(color)
            {
                return Err("invalid point cloud (max 50000 points)");
            }
        }
        if let Some(m) = &self.mesh {
            if m.vertices.len() > 50_000
                || m.indices.len() > 300_000
                || m.indices.len() % 3 != 0
                || !m.vertices.iter().all(valid_point)
                || m.indices.iter().any(|i| *i as usize >= m.vertices.len())
            {
                return Err("invalid mesh");
            }
        }
        if self
            .path
            .as_ref()
            .is_some_and(|p| p.len() > 10_000 || !p.iter().all(valid_point))
        {
            return Err("invalid path");
        }
        if let Some(markers) = &self.markers {
            if markers.len() > 256 {
                return Err("too many markers");
            }
            for m in markers {
                let valid = match m {
                    Marker::Box {
                        id,
                        pose,
                        size,
                        color: c,
                    } => {
                        id.len() <= 128
                            && pose.is_valid()
                            && valid_point(size)
                            && size.iter().all(|v| *v > 0.0)
                            && color(c)
                    }
                    Marker::Target {
                        id,
                        position,
                        radius,
                        color: c,
                    } => {
                        id.len() <= 128
                            && valid_point(position)
                            && radius.is_finite()
                            && *radius > 0.0
                            && *radius <= 1000.0
                            && color(c)
                    }
                };
                if !valid {
                    return Err("invalid marker");
                }
            }
        }
        Ok(())
    }
}
