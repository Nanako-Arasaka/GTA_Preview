use crate::{mock_sensors, protocol::*, sensors::SensorBatch, state::SharedStore};
use std::f32::consts::{FRAC_PI_2, PI, TAU};
use tokio::time::{interval, Duration, Instant, MissedTickBehavior};

const CRUISE_RADIUS: f32 = 8.0;
const CRUISE_YAW_RATE: f32 = 0.23;
const BODY_HALF_LENGTH: f32 = 0.1934;
const BODY_HALF_WIDTH: f32 = 0.0465;
const HIP_OFFSET: f32 = 0.0955;
const LEG_LINK: f32 = 0.213;
const FOOT_RADIUS: f32 = 0.022;
const FOOT_CENTER_X: f32 = -0.002;
const STANDING_THIGH: f32 = 0.8;
const SENSOR_INTERVAL: Duration = Duration::from_millis(125);

fn standing_height() -> f32 {
    2.0 * LEG_LINK * STANDING_THIGH.cos() - FOOT_CENTER_X * STANDING_THIGH.sin() + FOOT_RADIUS
}

fn trot_joints(seconds: f32, speed: f32, yaw_rate: f32, base_height: f32) -> Go2Joints {
    let motion = speed.abs() + yaw_rate.abs() * BODY_HALF_LENGTH;
    let cadence = (1.3 + 0.85 * motion).min(3.6);
    let lift = 0.065 * motion.min(1.0);
    let phase = (seconds * cadence).fract();
    let mut joints = [0.0; 12];

    for (angles, (front, side, offset)) in joints.chunks_exact_mut(3).zip([
        (1.0, 1.0, 0.0),   // FL
        (1.0, -1.0, 0.5),  // FR
        (-1.0, 1.0, 0.5),  // RL
        (-1.0, -1.0, 0.0), // RR
    ]) {
        let leg_phase = (phase + offset).fract();
        let (stride, clearance) = if leg_phase < 0.5 {
            // The planted foot moves backward relative to the body at ground speed.
            (0.5 - 2.0 * leg_phase, 0.0)
        } else {
            let u = 2.0 * leg_phase - 1.0;
            // Match stance velocity at lift-off and touchdown.
            (
                -0.5 - u + u * u * (6.0 - 4.0 * u),
                lift * (PI * u).sin().powi(2),
            )
        };
        let stride_seconds = stride / (2.0 * cadence);
        let vx = speed - yaw_rate * side * (BODY_HALF_WIDTH + HIP_OFFSET);
        let vy = yaw_rate * front * BODY_HALF_LENGTH;
        let x = FOOT_CENTER_X * STANDING_THIGH.cos() + vx * stride_seconds;
        let y = side * HIP_OFFSET + vy * stride_seconds;
        let z = FOOT_RADIUS - base_height + clearance;
        angles.copy_from_slice(&leg_ik(x, y, z, side));
    }
    joints
}

// Invert the official URDF chain for a foot collision-sphere center
// relative to its hip pivot. The sagittal knee solution bends backward.
fn leg_ik(x: f32, y: f32, z: f32, side: f32) -> [f32; 3] {
    let down = (y * y + z * z - HIP_OFFSET * HIP_OFFSET).max(0.0).sqrt();
    let hip = y.atan2(-z) - (side * HIP_OFFSET).atan2(down);
    let shin = LEG_LINK.hypot(FOOT_CENTER_X);
    let shin_offset = (-FOOT_CENTER_X).atan2(LEG_LINK);
    let cosine =
        (x * x + down * down - LEG_LINK * LEG_LINK - shin * shin) / (2.0 * LEG_LINK * shin);
    let knee = -cosine.clamp(-1.0, 1.0).acos();
    let thigh = (-x).atan2(down) - (shin * knee.sin()).atan2(LEG_LINK + shin * knee.cos());
    [hip, thigh, knee - shin_offset]
}

pub async fn run(store: SharedStore) {
    let start = Instant::now();
    let base_height = standing_height();
    let speed = CRUISE_RADIUS * CRUISE_YAW_RATE;
    let mut tick = interval(Duration::from_secs_f64(1.0 / 120.0));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut was_enabled = false;
    let mut next_sensors = start;
    let mut sensor_revision = 0;
    loop {
        tick.tick().await;
        let now = Instant::now();
        let sensor_config = {
            let store = store.read().await;
            if !store.snapshot.mock_enabled {
                was_enabled = false;
                continue;
            }
            let config = &store.snapshot.sensors;
            (!was_enabled || now >= next_sensors || sensor_revision != config.revision)
                .then(|| config.clone())
        };
        let seconds = now.duration_since(start).as_secs_f32();
        let t = seconds * CRUISE_YAW_RATE;
        let yaw = t + FRAC_PI_2;
        let joints = trot_joints(seconds, speed, CRUISE_YAW_RATE, base_height);
        let timestamp_ms = now_ms();
        let pose = Pose {
            position: [
                CRUISE_RADIUS * t.cos(),
                CRUISE_RADIUS * t.sin(),
                base_height,
            ],
            orientation: [0.0, 0.0, (yaw / 2.0).sin(), (yaw / 2.0).cos()],
        };
        let sensor_frames = sensor_config.and_then(|config| {
            sensor_revision = config.revision;
            next_sensors = now + SENSOR_INTERVAL;
            (!config.slots.is_empty()).then(|| SensorBatch {
                config_revision: config.revision,
                frames: mock_sensors::frames(&config.slots, &pose, timestamp_ms),
            })
        });
        let mut update = Update {
            version: VERSION,
            timestamp_ms,
            pose: Some(pose),
            status: Some(Status {
                speed_mps: speed,
                battery_percent: 87.0,
                mode: "MOCK · 巡航".into(),
                joints: joints.to_vec(),
            }),
            joints: Some(joints),
            sensor_frames,
            ..Update::default()
        };
        if !was_enabled {
            let mut cloud = PointCloud::default();
            for i in 0..2400 {
                let a = i as f32 * 2.399_963_1;
                let r = 12.0 + (i % 89) as f32 * 0.1;
                let z = (i % 31) as f32 * 0.075;
                cloud.points.push([r * a.cos(), r * a.sin(), z]);
                cloud.colors.push([0.1 + z * 0.1, 0.55 + z * 0.12, 0.65]);
            }
            update.point_cloud = Some(cloud);
            update.mesh = Some(Mesh {
                vertices: vec![],
                indices: vec![],
            });
            update.path = Some(
                (0..=180)
                    .map(|i| {
                        let a = i as f32 / 180.0 * TAU;
                        [CRUISE_RADIUS * a.cos(), CRUISE_RADIUS * a.sin(), 0.04]
                    })
                    .collect(),
            );
            let mut markers = mock_sensors::obstacle_markers();
            markers.push(Marker::Target {
                id: "waypoint".into(),
                position: [CRUISE_RADIUS, 0.0, 0.18],
                radius: 0.4,
                color: [0.65, 1.0, 0.3],
            });
            update.markers = Some(markers);
        }
        let mut store = store.write().await;
        if !store.snapshot.mock_enabled {
            was_enabled = false;
            continue;
        }
        if sensor_revision != store.snapshot.sensors.revision {
            update.sensor_frames = None;
        }
        store.apply(update, "mock");
        was_enabled = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn foot_heights(angles: Go2Joints, height: f32) -> Vec<f32> {
        angles
            .chunks_exact(3)
            .zip([1.0, -1.0, 1.0, -1.0])
            .map(|(leg, side)| {
                let pitch = leg[1] + leg[2];
                let z = -LEG_LINK * (leg[1].cos() + pitch.cos()) - FOOT_CENTER_X * pitch.sin();
                height + side * HIP_OFFSET * leg[0].sin() + z * leg[0].cos() - FOOT_RADIUS
            })
            .collect()
    }

    #[test]
    fn trot_lifts_opposite_diagonals_and_plants_support_feet() {
        let speed = CRUISE_RADIUS * CRUISE_YAW_RATE;
        let height = standing_height();
        let cadence = 1.3 + 0.85 * (speed + CRUISE_YAW_RATE * BODY_HALF_LENGTH);
        for (phase, expected) in [
            (0.25, [0.0, 0.065, 0.065, 0.0]),
            (0.75, [0.065, 0.0, 0.0, 0.065]),
        ] {
            let joints = trot_joints(phase / cadence, speed, CRUISE_YAW_RATE, height);
            for (actual, expected) in foot_heights(joints, height).into_iter().zip(expected) {
                assert!((actual - expected).abs() < 1e-5);
            }
        }
    }
}
