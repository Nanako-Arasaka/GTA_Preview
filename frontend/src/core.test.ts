import { describe, expect, it } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { toThree, toThreeRotation } from './coordinates';
import { springStep } from './camera';
import { cameraPoint } from './sensor-scene';
import { chaseFrameSchema } from './protocol';

describe('FLU -> Three proper rotation', () => {
  it('maps up and left while preserving handedness', () => {
    expect(toThree([0, 0, 1]).toArray()).toEqual([0, 1, -0]);
    const x = toThree([1, 0, 0]), y = toThree([0, 1, 0]);
    expect(x.cross(y).distanceTo(toThree([0, 0, 1]))).toBeLessThan(1e-6);
  });
  it('maps a +90 degree world yaw to the same forward direction', () => {
    const q = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
    const expected = toThree(new Vector3(1, 0, 0).applyQuaternion(q).toArray());
    const actual = toThree([1, 0, 0]).applyQuaternion(toThreeRotation(q.toArray()));
    expect(actual.distanceTo(expected)).toBeLessThan(1e-6);
  });
});
describe('rectified sensor projection', () => {
  it('maps pixel right to sensor right and composes the left camera yaw with base yaw', () => {
    const intrinsics = { width: 3, height: 3, fx: 2, fy: 2, cx: 1, cy: 1 };
    const pixel = cameraPoint(intrinsics, 2, 0, 2);
    expect(pixel.toArray()).toEqual([2, 1, 1]);
    const yaw90 = toThreeRotation([0, 0, Math.SQRT1_2, Math.SQRT1_2]);
    const center = cameraPoint(intrinsics, 1, 1, 2);
    expect(center.clone().applyQuaternion(yaw90).distanceTo(new Vector3(0, 0, -2))).toBeLessThan(1e-6);
    expect(center.applyQuaternion(yaw90).applyQuaternion(yaw90).distanceTo(new Vector3(-2, 0, 0))).toBeLessThan(1e-6);
  });
});
describe('critically damped chase spring', () => {
  it('converges without overshoot and agrees across frame rates', () => {
    const run = (hz: number) => {
      const p = new Vector3(), v = new Vector3(), target = new Vector3(10, 5, -2);
      for (let i = 0; i < hz * 3; i++) {
        springStep(p, v, target, 5, 1 / hz);
        expect(p.x).toBeLessThanOrEqual(10);
      }
      expect(p.distanceTo(target)).toBeLessThan(0.001);
      return p;
    };
    expect(run(30).distanceTo(run(144))).toBeLessThan(1e-6);
  });
});

describe('chase frame provenance', () => {
  const packet = { type: 'chase_frame', version: 1, seq: 1, received_at_ms: 100 };
  const image = { provider: 'fixture', width: 4, height: 3, jpeg_b64: 'AAAA' };
  const timing = { sensor_epoch: 0, capture_timestamp_ms: 50 };

  it('requires sensor timing for live output and excludes it from replay', () => {
    expect(chaseFrameSchema.safeParse({ ...packet, frame: { ...image, source: 'model' } }).success).toBe(false);
    expect(chaseFrameSchema.safeParse({ ...packet, frame: { ...image, ...timing, source: 'model' } }).success).toBe(true);
    expect(chaseFrameSchema.safeParse({ ...packet, frame: { ...image, ...timing, source: 'replay' } }).success).toBe(false);
    expect(chaseFrameSchema.safeParse({ ...packet, frame: { ...image, source: 'replay' } }).success).toBe(true);
  });
});
