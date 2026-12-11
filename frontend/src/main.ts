import './style.css';
import { ChaseCamera } from './camera';
import { ChaseView } from './chase-view';
import { HUD } from './hud';
import { StreamClient } from './network';
import { PreviewScene } from './scene';

const canvas = document.querySelector<HTMLCanvasElement>('#viewport')!;
const params = new URLSearchParams(location.search);
const url = params.get('ws') ?? `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/stream`;
const client = new StreamClient(url);
const chase = new ChaseView(client, params.get('view') === 'chase');
let drawScene: ((now: number) => void) | undefined;
let disposeScene: (() => void) | undefined;
try {
  const preview = new PreviewScene(canvas, params.get('model') === 'box' ? 'box' : 'go2');
  const camera = new ChaseCamera(preview.camera, canvas);
  const hud = new HUD(client, camera, preview);
  let generation = -1, seq = -1, previous = performance.now();
  drawScene = (now: number): void => {
    const elapsed = Math.max(0.001, (now - previous) / 1000), dt = Math.min(0.05, elapsed); previous = now;
    if (chase.active) {
      hud.update(elapsed, now);
      return;
    }
    if (client.generation !== generation) {
      generation = client.generation; seq = -1; preview.reset(); camera.reset();
    }
    if (client.latest && client.latest.seq !== seq) {
      preview.apply(client.latest); seq = client.latest.seq;
    }
    preview.sensors.applyFrames(client.sensorFrames);
    preview.update(dt); camera.update(preview.subject.position, preview.subject.quaternion, dt);
    preview.render(); hud.update(elapsed, now);
  };
  disposeScene = () => { camera.dispose(); preview.dispose(); };
} catch (error) {
  chase.disableScene();
  document.querySelector('#hud')!.textContent = `三维场景初始化失败（${String(error)}）`;
}
let animation = requestAnimationFrame(function animate(now: number): void {
  chase.update(now);
  drawScene?.(now);
  animation = requestAnimationFrame(animate);
});
window.addEventListener('pagehide', () => {
  cancelAnimationFrame(animation);
  client.close();
  disposeScene?.();
}, { once: true });
