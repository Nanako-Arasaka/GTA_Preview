import * as THREE from 'three';
import { positions, toThree, toThreeRotation } from './coordinates';
import type { Go2Model } from './go2-model';
import type { Marker, Snapshot } from './protocol';
import { SensorScene } from './sensor-scene';

export type LayerName = 'subject' | 'environment' | 'path' | 'markers';
export class PreviewScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(55, 1, 0.1, 500);
  readonly renderer: THREE.WebGLRenderer;
  readonly subject = new THREE.Group();
  readonly sensors = new SensorScene();
  readonly layers = { subject: this.subject, environment: new THREE.Group(), path: new THREE.Group(), markers: new THREE.Group() };
  private targetPosition = new THREE.Vector3(0, 0.6, 0);
  private targetRotation = new THREE.Quaternion();
  private readonly placeholder = new THREE.Group();
  private readonly heading = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0.45, 0), 1.1, 0x5ff2c2, 0.22, 0.12);
  private go2?: Go2Model;
  private joints: Snapshot['state']['joints'];
  private source: Snapshot['source'] = 'idle';
  private disposed = false;
  private cloud = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 0.075, vertexColors: true, sizeAttenuation: true }));
  private mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial({ color: 0x457e8a, roughness: 0.8, side: THREE.DoubleSide }));
  private line = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x5de3bb, transparent: true, opacity: 0.75 }));
  private revisions = { point_cloud: -1, mesh: -1, path: -1, markers: -1 };
  private firstPose = true;
  private resize = () => {
    this.camera.aspect = window.innerWidth / window.innerHeight; this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  };

  constructor(canvas: HTMLCanvasElement, model: 'go2' | 'box' = 'go2') {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.scene.background = new THREE.Color(0x0b141c);
    this.scene.fog = new THREE.FogExp2(0x0b141c, 0.019);
    this.scene.add(new THREE.HemisphereLight(0xd7f5ff, 0x253741, 2.5));
    const light = new THREE.DirectionalLight(0xffffff, 3); light.position.set(8, 18, 5); this.scene.add(light);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(180, 180), new THREE.MeshStandardMaterial({ color: 0x111e26, roughness: 1 }));
    floor.rotation.x = -Math.PI / 2; floor.position.y = -0.015; this.scene.add(floor);
    this.scene.add(new THREE.GridHelper(120, 120, 0x36525c, 0x20343f));
    const axes = new THREE.AxesHelper(2); axes.position.y = 0.02; this.scene.add(axes);
    for (const layer of Object.values(this.layers)) this.scene.add(layer);
    this.layers.environment.add(this.cloud, this.mesh); this.layers.path.add(this.line);
    this.subject.position.copy(this.targetPosition);
    this.buildPlaceholder();
    this.subject.add(this.placeholder, this.heading);
    this.subject.add(this.sensors.mounts);
    this.scene.add(this.sensors.captures);
    if (model === 'go2') void this.loadGo2();
    this.resize(); window.addEventListener('resize', this.resize);
  }
  private buildPlaceholder(): void {
    const shell = new THREE.MeshStandardMaterial({ color: 0xe1e9dc, metalness: 0.3, roughness: 0.42 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x24323a, roughness: 0.7 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.35, 0.55), shell); this.placeholder.add(body);
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.22, 0.46), new THREE.MeshStandardMaterial({ color: 0x5ff2c2, emissive: 0x1b8668, emissiveIntensity: 0.7 }));
    visor.position.set(0.66, 0.03, 0); this.placeholder.add(visor);
    for (const x of [-0.43, 0.43]) for (const z of [-0.29, 0.29]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.47, 0.13), dark);
      leg.position.set(x, -0.32, z); this.placeholder.add(leg);
      const joint = new THREE.Mesh(new THREE.SphereGeometry(0.105, 12, 8), shell);
      joint.position.set(x, -0.11, z); this.placeholder.add(joint);
    }
  }
  private async loadGo2(): Promise<void> {
    try {
      const { Go2Model } = await import('./go2-model');
      if (this.disposed) return;
      const go2 = await Go2Model.load();
      if (this.disposed) {
        go2.dispose();
        return;
      }
      this.go2 = go2;
      go2.setTarget(this.joints);
      go2.update(1);
      this.subject.add(go2.root);
      this.placeholder.visible = false;
      this.updateModelPlacement();
    } catch (error) {
      if (!this.disposed) {
        console.warn('Go2 模型加载失败，已使用方块占位模型。请检查 frontend/public/models/go2 下的 URDF 和网格路径。', error);
      }
    }
  }
  private updateModelPlacement(): void {
    // The original mock box has a taller base origin than the Go2.
    this.placeholder.position.y = this.source === 'mock' ? 0.65 - this.targetPosition.y : 0;
    this.heading.position.y = this.go2 ? 0.16 : 0.45 + this.placeholder.position.y;
    if (this.go2) {
      this.go2.root.position.y = this.source === 'idle' ? this.go2.standingHeight - this.targetPosition.y : 0;
    }
    this.sensors.mounts.position.y = this.go2?.root.position.y ?? 0;
  }
  reset(): void {
    this.revisions = { point_cloud: -1, mesh: -1, path: -1, markers: -1 };
    this.firstPose = true;
    this.sensors.configure(undefined);
  }
  apply(snapshot: Snapshot): void {
    const { state, revisions } = snapshot;
    this.source = snapshot.source;
    this.sensors.configure(snapshot.sensors);
    this.joints = state.joints;
    this.targetPosition.copy(toThree(state.pose.position)); this.targetRotation.copy(toThreeRotation(state.pose.orientation));
    this.go2?.setTarget(this.joints);
    this.updateModelPlacement();
    if (this.firstPose || this.subject.position.distanceToSquared(this.targetPosition) > 400) {
      this.subject.position.copy(this.targetPosition); this.subject.quaternion.copy(this.targetRotation); this.firstPose = false;
      this.go2?.update(1);
    }
    if (revisions.point_cloud !== this.revisions.point_cloud) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(positions(state.point_cloud.points), 3));
      const colors = state.point_cloud.colors.length ? state.point_cloud.colors.flat() : state.point_cloud.points.flatMap(() => [0.25, 0.8, 0.7]);
      g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      this.cloud.geometry.dispose(); this.cloud.geometry = g;
    }
    if (revisions.mesh !== this.revisions.mesh) {
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(positions(state.mesh.vertices), 3));
      g.setIndex(state.mesh.indices); if (state.mesh.indices.length) g.computeVertexNormals();
      this.mesh.geometry.dispose(); this.mesh.geometry = g;
    }
    if (revisions.path !== this.revisions.path) {
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(positions(state.path), 3));
      this.line.geometry.dispose(); this.line.geometry = g;
    }
    if (revisions.markers !== this.revisions.markers) {
      this.layers.markers.traverse(disposeObject); this.layers.markers.clear();
      state.markers.forEach(m => this.addMarker(m));
    }
    this.revisions = { ...revisions };
  }
  private addMarker(marker: Marker): void {
    const color = new THREE.Color(...marker.color);
    if (marker.kind === 'box') {
      const g = new THREE.BoxGeometry(marker.size[0], marker.size[2], marker.size[1]);
      const edges = new THREE.EdgesGeometry(g); g.dispose();
      const box = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color }));
      box.position.copy(toThree(marker.pose.position)); box.quaternion.copy(toThreeRotation(marker.pose.orientation));
      this.layers.markers.add(box);
    } else {
      const target = new THREE.Mesh(new THREE.TorusGeometry(marker.radius, 0.035, 8, 40), new THREE.MeshBasicMaterial({ color }));
      target.rotation.x = -Math.PI / 2; target.position.copy(toThree(marker.position)); this.layers.markers.add(target);
    }
  }
  update(dt: number): void {
    const alpha = 1 - Math.exp(-18 * dt);
    this.subject.position.lerp(this.targetPosition, alpha); this.subject.quaternion.slerp(this.targetRotation, alpha);
    this.go2?.update(alpha);
  }
  render(): void { this.renderer.render(this.scene, this.camera); }
  dispose(): void {
    this.disposed = true;
    window.removeEventListener('resize', this.resize);
    this.go2?.dispose();
    this.sensors.dispose();
    this.scene.traverse(disposeObject);
    this.renderer.dispose();
  }
}
function disposeObject(object: THREE.Object3D): void {
  const drawable = object as THREE.Mesh;
  drawable.geometry?.dispose();
  const materials = drawable.material ? (Array.isArray(drawable.material) ? drawable.material : [drawable.material]) : [];
  materials.forEach(material => material.dispose());
}
