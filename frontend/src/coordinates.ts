import { Quaternion, Vector3 } from 'three';

/** FLU (X forward, Y left, Z up) -> Three (X, Y up, Z): (x,z,-y).
 * This is Rx(-pi/2), a proper rotation with determinant +1. */
export function toThree(v: readonly number[]): Vector3 {
  return new Vector3(v[0], v[2], -v[1]);
}
export function toThreeRotation(q: readonly number[]): Quaternion {
  return new Quaternion(q[0], q[2], -q[1], q[3]).normalize();
}
export function positions(points: readonly (readonly number[])[]): Float32Array {
  const data = new Float32Array(points.length * 3);
  points.forEach((p, i) => { data[i * 3] = p[0]; data[i * 3 + 1] = p[2]; data[i * 3 + 2] = -p[1]; });
  return data;
}
