use crate::{
    protocol::{Marker, Pose, Vec3},
    sensors::{CameraModel, LidarModel, SensorData, SensorFrame, SensorModel, SensorSpec},
};
use base64::{prelude::BASE64_STANDARD, Engine};
use std::array;

struct Obstacle {
    center: Vec3,
    size: Vec3,
    color: [u8; 3],
}

// Camera pixels, lidar returns and scene markers observe the same obstacles.
const OBSTACLES: [Obstacle; 5] = [
    Obstacle {
        center: [3.0, 3.0, 0.75],
        size: [1.5, 2.0, 1.5],
        color: [255, 122, 51],
    },
    Obstacle {
        center: [11.0, 2.0, 0.6],
        size: [1.1, 1.6, 1.2],
        color: [72, 198, 233],
    },
    Obstacle {
        center: [0.0, 10.5, 0.65],
        size: [1.7, 1.6, 1.3],
        color: [249, 209, 96],
    },
    Obstacle {
        center: [-10.5, 2.0, 0.85],
        size: [1.2, 1.5, 1.7],
        color: [189, 151, 255],
    },
    Obstacle {
        center: [0.0, -5.5, 0.55],
        size: [1.6, 1.1, 1.1],
        color: [99, 230, 172],
    },
];

pub fn obstacle_markers() -> Vec<Marker> {
    OBSTACLES
        .iter()
        .enumerate()
        .map(|(i, obstacle)| Marker::Box {
            id: format!("obstacle-{:02}", i + 1),
            pose: Pose {
                position: obstacle.center,
                orientation: [0.0, 0.0, 0.0, 1.0],
            },
            size: obstacle.size,
            color: obstacle.color.map(|channel| f32::from(channel) / 255.0),
        })
        .collect()
}

pub fn frames(slots: &[SensorSpec], base_pose: &Pose, timestamp_ms: u64) -> Vec<SensorFrame> {
    slots
        .iter()
        .map(|slot| {
            let view = View::new(base_pose, &slot.extrinsics);
            let data = match &slot.model {
                SensorModel::Rgb(camera) => camera_data(&view, camera, false),
                SensorModel::Rgbd(camera) => camera_data(&view, camera, true),
                SensorModel::Lidar(lidar) => lidar_data(&view, lidar),
            };
            SensorFrame {
                sensor_id: slot.sensor_id.clone(),
                timestamp_ms,
                base_pose: base_pose.clone(),
                data,
            }
        })
        .collect()
}

// A virtual camera in the Mock world. It supplies a repeatable visual fixture
// for the JPEG transport, independent of the installed camera configurations.
pub fn chase_rgb(base: &Pose, width: u16, height: u16, timestamp_ms: u64) -> Vec<u8> {
    let heading = rotate(base.orientation, [1.0, 0.0, 0.0]);
    let heading = normalized([heading[0], heading[1], 0.0]);
    let mut offset = heading.map(|v| -2.4 * v);
    offset[2] = 1.28;
    let mut forward = heading.map(|v| 3.0 * v);
    forward[2] = -1.42;
    let forward = normalized(forward);
    let left = normalized(cross([0.0, 0.0, 1.0], forward));
    let view = View {
        origin: add(base.position, offset),
        basis: [forward, left, cross(forward, left)],
    };

    let [x, y, z, w] = base.orientation;
    let inverse = [-x, -y, -z, w];
    let local_view = View {
        origin: rotate(inverse, offset),
        basis: view.basis.map(|axis| rotate(inverse, axis)),
    };
    let mut robot = vec![
        Obstacle {
            center: [0.0, 0.0, 0.015],
            size: [0.57, 0.29, 0.16],
            color: [196, 213, 222],
        },
        Obstacle {
            center: [0.0, 0.0, 0.101],
            size: [0.46, 0.25, 0.036],
            color: [85, 117, 134],
        },
        Obstacle {
            center: [0.287, 0.0, 0.004],
            size: [0.07, 0.244, 0.10],
            color: [44, 66, 84],
        },
        Obstacle {
            center: [-0.287, 0.0, 0.013],
            size: [0.028, 0.163, 0.026],
            color: [112, 237, 206],
        },
    ];
    let phase = (timestamp_ms % 580) as f32 / 580.0 * std::f32::consts::TAU;
    for (leg_x, leg_y) in [
        (-0.19_f32, -0.15_f32),
        (-0.19, 0.15),
        (0.19, -0.15),
        (0.19, 0.15),
    ] {
        let swing = phase.sin() * (leg_x * leg_y).signum();
        robot.push(Obstacle {
            center: [leg_x + 0.055 * swing, leg_y, -0.119],
            size: [0.078, 0.085, 0.159],
            color: [98, 120, 137],
        });
        robot.push(Obstacle {
            center: [
                leg_x + 0.116 * swing,
                leg_y,
                -0.229 + 0.025 * swing.max(0.0),
            ],
            size: [0.053, 0.051, 0.154],
            color: [52, 71, 88],
        });
    }
    let robot_bounds = Obstacle {
        center: [0.0, 0.0, -0.12],
        size: [0.74, 0.43, 0.5],
        color: [0; 3],
    };

    let mut pixels = Vec::with_capacity(usize::from(width) * usize::from(height) * 3);
    let focal = f32::from(width) * 0.79;
    let width_center = (f32::from(width) - 1.0) * 0.5;
    let height_center = (f32::from(height) - 1.0) * 0.5;
    for v in 0..height {
        let sky = [21, 37, 53].map(|channel| channel + (v * 26 / height) as u8);
        for u in 0..width {
            let ray = [
                1.0,
                (width_center - f32::from(u)) / focal,
                (height_center - f32::from(v)) / focal,
            ];
            let mut hit = view.trace(ray, 0.1, 34.0);
            let local_ray = local_view.ray(ray);
            let limit = hit.map_or(34.0, |(depth, _)| depth);
            if intersect_box(local_view.origin, local_ray, &robot_bounds, 0.1, limit).is_some() {
                for part in &robot {
                    let limit = hit.map_or(34.0, |(depth, _)| depth);
                    if let Some(depth) =
                        intersect_box(local_view.origin, local_ray, part, 0.1, limit)
                    {
                        let point = add(local_view.origin, local_ray.map(|v| v * depth));
                        let top = (point[2] - part.center[2]) / (0.5 * part.size[2]);
                        let light = if top > 0.99 { 1.0 } else { 0.79 };
                        hit = Some((depth, part.color.map(|c| (f32::from(c) * light) as u8)));
                    }
                }
            }
            let pixel = hit.map_or(sky, |(depth, color)| {
                let fog = (depth - 5.0).max(0.0) / 37.0;
                array::from_fn(|i| {
                    (f32::from(color[i]) * (1.0 - fog) + f32::from(sky[i]) * fog) as u8
                })
            });
            pixels.extend(pixel);
        }
    }
    pixels
}

struct View {
    origin: Vec3,
    basis: [Vec3; 3],
}

impl View {
    fn new(base: &Pose, extrinsics: &Pose) -> Self {
        let origin = add(base.position, rotate(base.orientation, extrinsics.position));
        let basis = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
            .map(|axis| rotate(base.orientation, rotate(extrinsics.orientation, axis)));
        Self { origin, basis }
    }

    fn ray(&self, local: Vec3) -> Vec3 {
        array::from_fn(|i| {
            self.basis[0][i] * local[0] + self.basis[1][i] * local[1] + self.basis[2][i] * local[2]
        })
    }

    fn trace(&self, local: Vec3, near: f32, far: f32) -> Option<(f32, [u8; 3])> {
        let ray = self.ray(local);
        let ground = -self.origin[2] / ray[2];
        let mut hit = None;
        if ray[2] < 0.0 && (near..=far).contains(&ground) {
            let [x, y, _] = add(self.origin, ray.map(|component| component * ground));
            let checker = (x.floor() as i32 + y.floor() as i32) & 1;
            let color = if x.rem_euclid(1.0) < 0.07 || y.rem_euclid(1.0) < 0.07 {
                [90, 125, 130]
            } else if checker == 0 {
                [40, 65, 79]
            } else {
                [54, 79, 91]
            };
            hit = Some((ground, color));
        }
        for obstacle in &OBSTACLES {
            let limit = hit.map_or(far, |(distance, _)| distance);
            if let Some(distance) = intersect_box(self.origin, ray, obstacle, near, limit) {
                hit = Some((distance, obstacle.color));
            }
        }
        hit
    }
}

fn intersect_box(origin: Vec3, ray: Vec3, obstacle: &Obstacle, near: f32, far: f32) -> Option<f32> {
    let mut entry = f32::NEG_INFINITY;
    let mut exit = f32::INFINITY;
    for axis in 0..3 {
        let min = obstacle.center[axis] - obstacle.size[axis] * 0.5 - origin[axis];
        let max = min + obstacle.size[axis];
        if ray[axis].abs() < 1e-6 {
            if min > 0.0 || max < 0.0 {
                return None;
            }
            continue;
        }
        let a = min / ray[axis];
        let b = max / ray[axis];
        entry = entry.max(a.min(b));
        exit = exit.min(a.max(b));
    }
    let distance = if entry >= near { entry } else { exit };
    (entry <= exit && (near..=far).contains(&distance)).then_some(distance)
}

fn camera_data(view: &View, model: &CameraModel, rgbd: bool) -> SensorData {
    let i = &model.intrinsics;
    let mut rgb = Vec::with_capacity(i.pixel_count() * 3);
    let mut depth = if rgbd {
        Vec::with_capacity(i.pixel_count() * 2)
    } else {
        Vec::new()
    };
    // Cap raycasts when the file contains full-resolution calibrated intrinsics.
    let step_x = i.width.div_ceil(80);
    let step_y = i.height.div_ceil(48);
    let mut row = Vec::with_capacity(i.width as usize);
    for v in 0..i.height {
        if v % step_y == 0 {
            row.clear();
            for u in (0..i.width).step_by(step_x as usize) {
                let ray = i.ray(u, v);
                let sample = view.trace(ray, model.near_m, model.far_m).map_or_else(
                    || {
                        let shade = (v * 40 / i.height) as u8;
                        (0, [22 + shade, 48 + shade, 75 + shade])
                    },
                    |(distance, color)| ((distance * 1000.0).round() as u16, color),
                );
                row.extend(std::iter::repeat_n(
                    sample,
                    step_x.min(i.width - u) as usize,
                ));
            }
        }
        for (z_mm, color) in &row {
            rgb.extend(color);
            if rgbd {
                depth.extend(z_mm.to_le_bytes());
            }
        }
    }
    let rgb8_b64 = BASE64_STANDARD.encode(rgb);
    if rgbd {
        SensorData::Rgbd {
            depth_u16le_b64: BASE64_STANDARD.encode(depth),
            rgb8_b64: Some(rgb8_b64),
        }
    } else {
        SensorData::Rgb { rgb8_b64 }
    }
}

fn lidar_data(view: &View, model: &LidarModel) -> SensorData {
    let mut points = Vec::new();
    for row in 0..=8 {
        let e = sample_angle(model.elevation_deg, row as f32 / 8.0);
        for column in 0..72 {
            let a = sample_angle(model.azimuth_deg, column as f32 / 72.0);
            let ray = [e.cos() * a.cos(), e.cos() * a.sin(), e.sin()];
            if let Some((range, _)) = view.trace(ray, model.near_m, model.far_m) {
                points.push(ray.map(|component| component * range));
            }
        }
    }
    SensorData::Lidar { points }
}

fn sample_angle([min, max]: [f32; 2], t: f32) -> f32 {
    (min + (max - min) * t).to_radians()
}

fn add(a: Vec3, b: Vec3) -> Vec3 {
    array::from_fn(|i| a[i] + b[i])
}

fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn normalized(v: Vec3) -> Vec3 {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    v.map(|x| x / norm)
}

fn rotate(q: [f32; 4], v: Vec3) -> Vec3 {
    let scale = q.iter().map(|v| v * v).sum::<f32>().sqrt();
    let [x, y, z, w] = q.map(|component| component / scale);
    let xyz = [x, y, z];
    let correction = cross(xyz, v).map(|value| 2.0 * value);
    let second = cross(xyz, correction);
    array::from_fn(|i| v[i] + w * correction[i] + second[i])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sensors::{parse_config, DEFAULT_CONFIG};
    use std::f32::consts::FRAC_1_SQRT_2;

    #[test]
    fn side_cameras_keep_their_orientation_as_the_base_turns() {
        let slots = parse_config(DEFAULT_CONFIG).unwrap();
        let base = Pose {
            position: [0.0, 0.0, 0.32],
            orientation: [0.0, 0.0, FRAC_1_SQRT_2, FRAC_1_SQRT_2],
        };
        for (id, expected_x) in [("cam_left", -1.0), ("cam_right", 1.0)] {
            let slot = slots.iter().find(|slot| slot.sensor_id == id).unwrap();
            let view = View::new(&base, &slot.extrinsics);
            let forward = view.ray([1.0, 0.0, 0.0]);
            assert!((forward[0] - expected_x).abs() < 1e-6);
            assert!(forward[1].abs() < 1e-6);
            assert!(forward[2].abs() < 1e-6);
            assert!((view.origin[0] - 0.12 * expected_x).abs() < 1e-6);
        }
    }
}
