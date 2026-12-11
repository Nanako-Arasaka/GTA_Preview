import { MathUtils, PerspectiveCamera, Quaternion, Spherical, Vector3 } from 'three';

export interface CameraSettings { distance: number; height: number; damping: number }

/** Exact critically damped spring step. Stable for variable frame durations. */
export function springStep(position: Vector3, velocity: Vector3, target: Vector3, omega: number, dt: number): void {
  const displacement = position.clone().sub(target);
  const impulse = velocity.clone().addScaledVector(displacement, omega);
  const decay = Math.exp(-omega * dt);
  position.copy(target).add(displacement.addScaledVector(impulse, dt).multiplyScalar(decay));
  velocity.addScaledVector(impulse, -omega * dt).multiplyScalar(decay);
}

export class ChaseCamera {
  readonly settings: CameraSettings = { distance: 7, height: 3.5, damping: 5 };
  private velocity = new Vector3();
  private lookAt = new Vector3();
  private initialized = false;
  private orbit = 0;
  private pitch = 0;
  private zoom = 1;
  private manualUntil = 0;
  private dragging = false;
  private pointer = -1;
  private previous = { x: 0, y: 0 };
  private abort = new AbortController();

  constructor(private camera: PerspectiveCamera, canvas: HTMLCanvasElement) {
    const signal = this.abort.signal;
    canvas.addEventListener('pointerdown', e => {
      if (e.button !== 0 || this.dragging) return;
      this.dragging = true; this.pointer = e.pointerId;
      this.previous = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
    }, { signal });
    canvas.addEventListener('pointermove', e => {
      if (!this.dragging || e.pointerId !== this.pointer) return;
      this.orbit -= (e.clientX - this.previous.x) * 0.006;
      this.pitch = MathUtils.clamp(this.pitch + (e.clientY - this.previous.y) * 0.005, -0.65, 0.55);
      this.previous = { x: e.clientX, y: e.clientY }; this.manualUntil = performance.now() + 4000;
    }, { signal });
    const stop = () => {
      if (!this.dragging) return;
      this.dragging = false; this.manualUntil = performance.now() + 4000;
    };
    canvas.addEventListener('pointerup', stop, { signal });
    canvas.addEventListener('pointercancel', stop, { signal });
    canvas.addEventListener('lostpointercapture', stop, { signal });
    canvas.addEventListener('wheel', e => {
      e.preventDefault(); this.zoom = MathUtils.clamp(this.zoom * Math.exp(e.deltaY * 0.001), 0.4, 2.5);
      this.manualUntil = performance.now() + 4000;
    }, { signal, passive: false });
    window.addEventListener('keydown', e => {
      if (e.code === 'KeyR' && !(e.target instanceof HTMLInputElement)) this.recenter();
    }, { signal });
  }
  get mode(): string { return this.dragging || performance.now() < this.manualUntil ? '自由观察' : '平滑追尾'; }
  recenter(): void { this.manualUntil = 0; }
  reset(): void { this.initialized = false; this.velocity.set(0, 0, 0); }
  update(position: Vector3, orientation: Quaternion, dt: number): void {
    const returning = !this.dragging && performance.now() > this.manualUntil;
    if (returning) {
      const f = Math.exp(-4 * dt);
      this.orbit = MathUtils.euclideanModulo(this.orbit + Math.PI, Math.PI * 2) - Math.PI;
      this.orbit *= f; this.pitch *= f; this.zoom = MathUtils.lerp(this.zoom, 1, 1 - f);
    }
    const forward = new Vector3(1, 0, 0).applyQuaternion(orientation);
    forward.y = 0;
    if (forward.lengthSq() < 0.001) forward.set(1, 0, 0);
    forward.normalize();
    const offset = forward.clone().multiplyScalar(-this.settings.distance);
    offset.y = this.settings.height;
    const spherical = new Spherical().setFromVector3(offset);
    spherical.theta += this.orbit;
    spherical.phi = MathUtils.clamp(spherical.phi + this.pitch, 0.12, Math.PI / 2 - 0.08);
    spherical.radius *= this.zoom;
    const desired = position.clone().add(new Vector3().setFromSpherical(spherical));
    desired.y = Math.max(0.3, desired.y);
    const look = position.clone().addScaledVector(forward, 0.8); look.y += 0.3;
    if (!this.initialized) {
      this.camera.position.copy(desired); this.lookAt.copy(look); this.initialized = true;
    }
    springStep(this.camera.position, this.velocity, desired, this.settings.damping, dt);
    this.lookAt.lerp(look, 1 - Math.exp(-this.settings.damping * dt));
    this.camera.lookAt(this.lookAt);
  }
  dispose(): void { this.abort.abort(); }
}
