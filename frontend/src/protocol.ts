import { z } from 'zod';

const scalar = z.number().finite().min(-1_000_000).max(1_000_000);
const vec3 = z.tuple([scalar, scalar, scalar]);
const color = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]);
const quaternion = z.tuple([z.number(), z.number(), z.number(), z.number()])
  .refine(q => Math.abs(q.reduce((sum, v) => sum + v * v, 0) - 1) < 0.02, 'invalid quaternion');
const pose = z.object({ position: vec3, orientation: quaternion });
const sequence = z.number().int().nonnegative();
const sensorId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const intrinsics = z.object({
  width: z.number().int().min(1).max(640), height: z.number().int().min(1).max(480),
  fx: z.number().min(1).max(10_000), fy: z.number().min(1).max(10_000),
  cx: z.number(), cy: z.number(),
}).refine(i => i.cx >= -0.5 && i.cx <= i.width - 0.5 && i.cy >= -0.5 && i.cy <= i.height - 0.5);
const range = { near_m: z.number().min(0.01).max(60), far_m: z.number().min(0.01).max(60) };
const angles = (limit: number) => z.tuple([z.number().min(-limit), z.number().max(limit)])
  .refine(([start, end]) => start < end);
const camera = { ...range, intrinsics };
const sensorSpec = z.object({
  sensor_id: sensorId, extrinsics: pose,
  model: z.discriminatedUnion('type', [
    z.object({ type: z.literal('rgb'), ...camera }),
    z.object({ type: z.literal('rgbd'), ...camera }),
    z.object({ type: z.literal('lidar'), ...range, azimuth_deg: angles(180), elevation_deg: angles(90) }),
  ]).refine(model => model.near_m < model.far_m),
});
const sensorConfig = z.object({
  revision: sequence, epoch: sequence,
  slots: z.array(sensorSpec).max(8).refine(slots => new Set(slots.map(s => s.sensor_id)).size === slots.length),
});
const rgb = z.string().max(1_228_800);
export const sensorFrameSchema = z.object({
  type: z.literal('sensor_frame'), version: z.literal(1), seq: sequence, epoch: sequence,
  frame: z.object({
    sensor_id: sensorId, timestamp_ms: sequence, base_pose: pose,
    data: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('rgb'), rgb8_b64: rgb }),
      z.object({ kind: z.literal('rgbd'), depth_u16le_b64: z.string().max(819_200), rgb8_b64: rgb.optional() }),
      z.object({ kind: z.literal('lidar'), points: z.array(vec3).max(20_000) }),
    ]),
  }),
});
export const chaseFrameSchema = z.object({
  type: z.literal('chase_frame'), version: z.literal(1), seq: sequence,
  received_at_ms: sequence,
  frame: z.object({
    source: z.enum(['simulation', 'replay', 'model']),
    provider: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    width: z.number().int().min(1).max(1280), height: z.number().int().min(1).max(720),
    jpeg_b64: z.string().min(4).max(699_052),
    sensor_epoch: sequence.optional(),
    capture_timestamp_ms: sequence.positive().optional(),
  }).refine(({ source, sensor_epoch, capture_timestamp_ms }) =>
    source === 'replay'
      ? sensor_epoch === undefined && capture_timestamp_ms === undefined
      : sensor_epoch !== undefined && capture_timestamp_ms !== undefined, 'invalid chase source timing'),
});
const angle = z.number().finite();
const go2Joints = z.tuple([
  angle, angle, angle, // FL hip, thigh, calf
  angle, angle, angle, // FR
  angle, angle, angle, // RL
  angle, angle, angle, // RR
]);
const marker = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('box'), id: z.string(), pose, size: vec3, color }),
  z.object({ kind: z.literal('target'), id: z.string(), position: vec3, radius: z.number().positive(), color }),
]);
export const snapshotSchema = z.object({
  type: z.literal('snapshot'), version: z.literal(1), seq: sequence,
  sent_at_ms: z.number(), received_at_ms: z.number(), source_timestamp_ms: z.number(),
  source: z.enum(['idle', 'mock', 'external']), mock_enabled: z.boolean(),
  sensors: sensorConfig.optional(),
  revisions: z.object({ point_cloud: z.number(), mesh: z.number(), path: z.number(), markers: z.number() }),
  state: z.object({
    pose,
    status: z.object({ speed_mps: z.number(), battery_percent: z.number(), mode: z.string(), joints: z.array(angle).max(256).optional() }),
    joints: go2Joints.nullish(),
    point_cloud: z.object({ points: z.array(vec3).max(50_000), colors: z.array(color).max(50_000) }),
    mesh: z.object({ vertices: z.array(vec3).max(50_000), indices: z.array(z.number().int().nonnegative()).max(300_000) }),
    path: z.array(vec3).max(10_000), markers: z.array(marker).max(256),
  }),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export type Go2Joints = z.infer<typeof go2Joints>;
export type Pose = z.infer<typeof pose>;
export type Marker = z.infer<typeof marker>;
export type SensorSpec = z.infer<typeof sensorSpec>;
export type SensorConfig = z.infer<typeof sensorConfig>;
export type SensorFrame = z.infer<typeof sensorFrameSchema>;
export type ChaseFrame = z.infer<typeof chaseFrameSchema>;
export type Intrinsics = z.infer<typeof intrinsics>;
