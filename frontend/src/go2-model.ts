import { Box3, BufferGeometry, Group, LoadingManager, MathUtils, Mesh, Texture } from 'three';
import type { Material, Object3D } from 'three';
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import URDFLoader from 'urdf-loader';
import type { URDFJoint, URDFRobot } from 'urdf-loader';
import type { Go2Joints } from './protocol';

const LEGS = ['FL', 'FR', 'RL', 'RR'];
const JOINT_NAMES = LEGS.flatMap(leg => ['hip', 'thigh', 'calf'].map(part => `${leg}_${part}_joint`));
const STANDING: Go2Joints = [0, 0.8, -1.6, 0, 0.8, -1.6, 0, 0.8, -1.6, 0, 0.8, -1.6];

export class Go2Model {
  readonly root = new Group();
  readonly standingHeight: number;
  private target: Go2Joints = STANDING;

  private constructor(robot: URDFRobot, private readonly joints: URDFJoint[]) {
    this.root.rotation.x = -Math.PI / 2;
    this.root.add(robot);
    this.update(1);
    this.standingHeight = -new Box3().setFromObject(this.root, true).min.y;
    if (!Number.isFinite(this.standingHeight) || this.standingHeight <= 0) {
      throw new Error('Go2 模型没有有效的站立网格');
    }
  }

  static async load(): Promise<Go2Model> {
    const base = new URL(import.meta.env.BASE_URL, document.baseURI);
    const url = new URL('models/go2/urdf/go2_description.urdf', base);
    const packageRoot = new URL('..', url).href.replace(/\/$/, '');
    const manager = new LoadingManager();
    const downloadsDone = new Promise<void>(resolve => { manager.onLoad = resolve; });
    let failure: Error | undefined;
    manager.onError = path => { failure ??= new Error(`无法读取模型资源 ${path}`); };
    const loader = new URDFLoader(manager);
    loader.packages = name => {
      if (name !== 'go2_description') throw new Error(`未知的 URDF 资源包 ${name}`);
      return packageRoot;
    };

    const stl = new STLLoader(manager);
    const collada = new ColladaLoader(manager);
    const cache = new Map<string, Promise<Object3D | BufferGeometry>>();
    const attachments: Promise<void>[] = [];
    loader.loadMeshCb = (path, _manager, material, done) => {
      let asset = cache.get(path);
      if (!asset) {
        const extension = new URL(path).pathname.split('.').at(-1)?.toLowerCase();
        if (extension === 'stl') {
          asset = stl.loadAsync(path);
        } else if (extension === 'dae') {
          // URDFLoader clears the attached scene's root rotation, undoing
          // ColladaLoader's Z-up to Y-up rotation for the official meshes.
          asset = collada.loadAsync(path).then(result => result.scene);
        } else {
          failure ??= new Error(`不支持的 URDF 网格文件 ${path}`);
          return;
        }
        cache.set(path, asset);
      }
      attachments.push(asset.then(mesh => {
        done(mesh instanceof BufferGeometry ? new Mesh(mesh, material) : mesh.clone(true));
      }).catch((cause: unknown) => {
        failure ??= new Error(`无法解析 Go2 网格 ${path}`, { cause });
      }));
    };

    const robot = await loader.loadAsync(url.href);
    await Promise.all([downloadsDone, ...attachments]);
    try {
      if (failure) throw failure;
      const joints = JOINT_NAMES.map(name => {
        const joint = robot.joints[name];
        if (joint?.jointType !== 'revolute') throw new Error(`缺少 Go2 转动关节 ${name}`);
        return joint;
      });
      return new Go2Model(robot, joints);
    } catch (error) {
      disposeMeshes(robot);
      throw error;
    }
  }

  setTarget(joints?: Go2Joints | null): void {
    this.target = joints ?? STANDING;
  }

  update(alpha: number): void {
    this.joints.forEach((joint, index) => {
      const target = MathUtils.clamp(this.target[index], joint.limit.lower, joint.limit.upper);
      const current = joint.jointValue?.[0] ?? target;
      joint.setJointValue(MathUtils.lerp(current, target, alpha));
    });
  }

  dispose(): void {
    this.root.removeFromParent();
    disposeMeshes(this.root);
  }
}

function disposeMeshes(root: Object3D): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  root.traverse(object => {
    if (!(object instanceof Mesh)) return;
    geometries.add(object.geometry);
    const entries = Array.isArray(object.material) ? object.material : [object.material];
    entries.forEach(material => materials.add(material));
  });
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof Texture) textures.add(value);
    }
    material.dispose();
  }
  textures.forEach(texture => texture.dispose());
  geometries.forEach(geometry => geometry.dispose());
}
