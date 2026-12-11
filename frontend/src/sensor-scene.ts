import * as THREE from 'three';
import { toThree, toThreeRotation } from './coordinates';
import type { Intrinsics, Pose, SensorConfig, SensorFrame, SensorSpec } from './protocol';

type Overlay = 'cameraRanges' | 'lidarRange' | 'depthCloud' | 'lidarCloud' | 'projections';
const COLORS = { rgbd: 0x66e7be, rgb: 0x84b6ff, lidar: 0xf6c76b };
const DEPTH_POINT_LIMIT = 6_000;
const LIDAR_POINT_LIMIT = 20_000;

export class SensorScene {
  readonly mounts = new THREE.Group();
  readonly captures = new THREE.Group();
  readonly overlays: Record<Overlay, boolean> = {
    cameraRanges: true, lidarRange: true, depthCloud: true, lidarCloud: true, projections: false,
  };
  views: readonly SensorView[] = [];
  private config?: SensorConfig;
  private readonly disabled = new Set<string>();

  configure(config?: SensorConfig): void {
    if (config?.revision !== this.config?.revision) {
      this.views.forEach(view => view.dispose());
      this.views = config?.slots.map(spec => new SensorView(spec)) ?? [];
      if (config) {
        for (const id of this.disabled) {
          if (!config.slots.some(slot => slot.sensor_id === id)) this.disabled.delete(id);
        }
      }
      for (const view of this.views) {
        this.mounts.add(view.mount);
        this.captures.add(view.capture);
        view.setVisibility(this.enabled(view.spec.sensor_id), this.overlays);
      }
    } else if (config?.epoch !== this.config?.epoch) {
      this.views.forEach(view => view.clear());
    }
    this.config = config;
  }

  applyFrames(frames: ReadonlyMap<string, SensorFrame>): void {
    for (const view of this.views) {
      if (!this.enabled(view.spec.sensor_id)) continue;
      const frame = frames.get(view.spec.sensor_id);
      if (frame && frame.epoch === this.config?.epoch && view.apply(frame)) {
        view.setVisibility(this.enabled(view.spec.sensor_id), this.overlays);
      }
    }
  }

  enabled(id: string): boolean { return !this.disabled.has(id); }

  setEnabled(id: string, enabled: boolean): void {
    if (enabled) this.disabled.delete(id);
    else this.disabled.add(id);
    this.refreshVisibility();
  }

  setOverlay(overlay: Overlay, enabled: boolean): void {
    this.overlays[overlay] = enabled;
    this.refreshVisibility();
  }

  private refreshVisibility(): void {
    this.views.forEach(view => view.setVisibility(this.enabled(view.spec.sensor_id), this.overlays));
  }

  dispose(): void { this.configure(undefined); }
}

class SensorView {
  readonly mount = new THREE.Group();
  readonly capture = new THREE.Group();
  readonly rgb?: SensorImage;
  readonly depth?: SensorImage;
  pointCount?: number;
  private readonly range: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly marker: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  private readonly points?: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
  private readonly projection?: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private readonly texture?: THREE.CanvasTexture;
  private frameSeq = -1;

  constructor(readonly spec: SensorSpec) {
    const { model, extrinsics } = spec;
    this.mount.name = spec.sensor_id;
    setPose(this.mount, extrinsics);
    const local = new THREE.Group();
    setPose(local, extrinsics);
    this.capture.add(local);

    const color = COLORS[model.type];
    this.range = new THREE.LineSegments(
      rangeGeometry(model), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.55, depthWrite: false }),
    );
    this.marker = new THREE.Mesh(
      new THREE.SphereGeometry(0.027, 10, 6), new THREE.MeshBasicMaterial({ color, depthTest: false, depthWrite: false }),
    );
    this.marker.renderOrder = 1;
    this.mount.add(this.marker, this.range);

    if (model.type !== 'lidar') {
      this.rgb = new SensorImage(model.intrinsics);
      this.texture = new THREE.CanvasTexture(this.rgb.canvas);
      this.texture.colorSpace = THREE.SRGBColorSpace;
      this.texture.generateMipmaps = false;
      this.texture.minFilter = THREE.LinearFilter;
      const distance = Math.min(model.far_m, Math.max(model.near_m, 0.9));
      this.projection = new THREE.Mesh(imagePlane(model.intrinsics, distance), new THREE.MeshBasicMaterial({
        map: this.texture, side: THREE.DoubleSide, transparent: true, opacity: 0.78, depthWrite: false,
      }));
      local.add(this.projection);
    }

    if (model.type !== 'rgb') {
      const capacity = model.type === 'lidar' ? LIDAR_POINT_LIMIT : DEPTH_POINT_LIMIT;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage));
      geometry.setDrawRange(0, 0);
      this.points = new THREE.Points(geometry, new THREE.PointsMaterial({
        color, size: model.type === 'lidar' ? 0.047 : 0.032, sizeAttenuation: true,
        transparent: true, opacity: 0.78, depthWrite: false,
      }));
      this.points.frustumCulled = false;
      local.add(this.points);
    }

    if (model.type === 'rgbd') this.depth = new SensorImage(model.intrinsics);
  }

  setVisibility(enabled: boolean, overlays: SensorScene['overlays']): void {
    const type = this.spec.model.type;
    this.mount.visible = enabled;
    this.range.visible = type === 'lidar' ? overlays.lidarRange : overlays.cameraRanges;
    this.capture.visible = enabled && this.frameSeq >= 0;
    if (this.points) this.points.visible = type === 'lidar' ? overlays.lidarCloud : overlays.depthCloud;
    if (this.projection) this.projection.visible = overlays.projections && !!this.rgb?.ready;
  }

  apply(wire: SensorFrame): boolean {
    if (wire.seq <= this.frameSeq) return false;
    this.frameSeq = wire.seq;
    const { frame } = wire;
    const { data } = frame;
    const { model } = this.spec;
    if (data.kind !== model.type) return false;

    if (data.kind === 'lidar' && model.type === 'lidar') {
      const points = this.points!.geometry;
      const buffer = points.getAttribute('position');
      data.points.forEach(([x, y, z], i) => buffer.setXYZ(i, x, z, -y));
      points.setDrawRange(0, data.points.length);
      this.pointCount = data.points.length;
      buffer.needsUpdate = true;
    } else if (data.kind !== 'lidar' && model.type !== 'lidar') {
      const i = model.intrinsics;
      const count = i.width * i.height;
      const rgb = data.rgb8_b64 === undefined ? undefined : decodeBytes(data.rgb8_b64, count * 3);
      const depth = data.kind === 'rgbd' ? decodeBytes(data.depth_u16le_b64, count * 2) : undefined;
      if ((data.rgb8_b64 !== undefined && !rgb) || (data.kind === 'rgbd' && !depth)) return false;
      if (rgb) {
        this.rgb!.writeRgb(rgb);
        this.texture!.needsUpdate = true;
      } else {
        this.rgb!.clear();
      }
      if (depth) {
        const millimeters = new DataView(depth.buffer);
        this.depth!.writeDepth(millimeters, model.near_m, model.far_m);
        this.writeDepthCloud(millimeters, i, model.near_m, model.far_m);
      }
    }

    setPose(this.capture, frame.base_pose);
    return true;
  }

  private writeDepthCloud(depth: DataView, i: Intrinsics, near: number, far: number): void {
    const geometry = this.points!.geometry;
    const buffer = geometry.getAttribute('position');
    const step = Math.max(1, Math.ceil(Math.sqrt(i.width * i.height / DEPTH_POINT_LIMIT)));
    const point = new THREE.Vector3();
    let count = 0;
    for (let v = 0; v < i.height && count < DEPTH_POINT_LIMIT; v += step) {
      for (let u = 0; u < i.width && count < DEPTH_POINT_LIMIT; u += step) {
        const z = depth.getUint16((v * i.width + u) * 2, true) / 1_000;
        if (z === 0 || z < near - 0.001 || z > far + 0.001) continue;
        cameraPoint(i, u, v, z, point);
        buffer.setXYZ(count++, point.x, point.y, point.z);
      }
    }
    geometry.setDrawRange(0, count);
    buffer.needsUpdate = true;
  }

  clear(): void {
    this.frameSeq = -1;
    this.capture.visible = false;
    this.rgb?.clear();
    this.depth?.clear();
    this.points?.geometry.setDrawRange(0, 0);
    this.pointCount = undefined;
  }

  dispose(): void {
    this.mount.removeFromParent();
    this.capture.removeFromParent();
    this.texture?.dispose();
    for (const item of [this.range, this.marker, this.points, this.projection]) {
      item?.geometry.dispose();
      item?.material.dispose();
    }
  }
}

class SensorImage {
  readonly canvas = document.createElement('canvas');
  ready = false;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly image: ImageData;

  constructor({ width, height }: Intrinsics) {
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d')!;
    this.image = this.ctx.createImageData(width, height);
  }

  writeRgb(bytes: Uint8Array): void {
    const pixels = this.image.data;
    for (let i = 0, rgb = 0; i < pixels.length; i += 4, rgb += 3) {
      pixels[i] = bytes[rgb];
      pixels[i + 1] = bytes[rgb + 1];
      pixels[i + 2] = bytes[rgb + 2];
      pixels[i + 3] = 255;
    }
    this.present();
  }

  writeDepth(depth: DataView, near: number, far: number): void {
    const pixels = this.image.data;
    for (let i = 0; i < pixels.length; i += 4) {
      const mm = depth.getUint16(i / 2, true);
      if (mm === 0) {
        pixels[i] = 13;
        pixels[i + 1] = 25;
        pixels[i + 2] = 36;
        pixels[i + 3] = 255;
        continue;
      }
      const t = THREE.MathUtils.clamp((mm / 1_000 - near) / (far - near), 0, 1);
      pixels[i] = 244 - 201 * t;
      pixels[i + 1] = 206 - 83 * t;
      pixels[i + 2] = 102 + 107 * t;
      pixels[i + 3] = 255;
    }
    this.present();
  }

  clear(): void {
    if (!this.ready) return;
    this.ready = false;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private present(): void {
    this.ctx.putImageData(this.image, 0, 0);
    this.ready = true;
  }
}

function decodeBytes(value: string, bytes: number): Uint8Array | undefined {
  if (value.length !== Math.ceil(bytes / 3) * 4) return;
  try {
    const decoded = atob(value);
    if (decoded.length !== bytes) return;
    const buffer = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i++) buffer[i] = decoded.charCodeAt(i);
    return buffer;
  } catch {
    return undefined;
  }
}

function setPose(object: THREE.Object3D, pose: Pose): void {
  object.position.copy(toThree(pose.position));
  object.quaternion.copy(toThreeRotation(pose.orientation));
}

/** Rectified optical pixel -> FLU (z,-x,-y) -> Three (z,-y,x). */
export function cameraPoint(i: Intrinsics, u: number, v: number, z: number, target = new THREE.Vector3()): THREE.Vector3 {
  return target.set(z, (i.cy - v) * z / i.fy, (u - i.cx) * z / i.fx);
}

function corners(i: Intrinsics, depth: number): THREE.Vector3[] {
  return [
    cameraPoint(i, -0.5, -0.5, depth), cameraPoint(i, i.width - 0.5, -0.5, depth),
    cameraPoint(i, i.width - 0.5, i.height - 0.5, depth), cameraPoint(i, -0.5, i.height - 0.5, depth),
  ];
}

function imagePlane(i: Intrinsics, depth: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry().setFromPoints(corners(i, depth));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 1, 0, 0, 0], 2));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  return geometry;
}

function rangeGeometry(model: SensorSpec['model']): THREE.BufferGeometry {
  const segments: THREE.Vector3[] = [];
  const radius = Math.min(2.3, model.far_m);
  const origin = new THREE.Vector3();
  if (model.type === 'lidar') {
    const [left, right] = model.azimuth_deg.map(THREE.MathUtils.degToRad);
    const [lower, upper] = model.elevation_deg.map(THREE.MathUtils.degToRad);
    const sample = (a: number, e: number) => toThree([
      radius * Math.cos(e) * Math.cos(a), radius * Math.cos(e) * Math.sin(a), radius * Math.sin(e),
    ]);
    const divisions = 32;
    for (let step = 0; step < divisions; step++) {
      const start = THREE.MathUtils.lerp(left, right, step / divisions);
      const end = THREE.MathUtils.lerp(left, right, (step + 1) / divisions);
      for (const height of [lower, (lower + upper) / 2, upper]) segments.push(sample(start, height), sample(end, height));
    }
    for (let step = 0; step <= 4; step++) {
      const a = THREE.MathUtils.lerp(left, right, step / 4);
      const low = sample(a, lower);
      const high = sample(a, upper);
      segments.push(origin, low, low, high, high, origin);
    }
  } else {
    const near = corners(model.intrinsics, model.near_m * radius / model.far_m);
    const far = corners(model.intrinsics, radius);
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) % 4;
      segments.push(origin, far[i], near[i], near[next], far[i], far[next]);
    }
  }
  return new THREE.BufferGeometry().setFromPoints(segments);
}
