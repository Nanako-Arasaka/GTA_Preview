import type { ChaseCamera } from './camera';
import type { StreamClient } from './network';
import type { PreviewScene, LayerName } from './scene';
import { SensorPanel } from './sensor-panel';

export class HUD {
  private root: HTMLElement;
  private readonly sensorPanel: SensorPanel;
  private lastUpdate = 0;
  private fps = 0;
  constructor(private client: StreamClient, private camera: ChaseCamera, preview: PreviewScene) {
    this.root = document.querySelector<HTMLElement>('#hud')!;
    this.root.innerHTML = `
      <header class="topbar"><div class="brand"><span class="brand-icon">G</span><div><h1>GTA<span>PREVIEW</span></h1><p>ROBOTICS / REALTIME SANDBOX</p></div></div><div class="session"><span class="dot" id="connection-dot"></span><span id="connection">正在连接</span><span class="separator">/</span><span id="source">MOCK WORLD</span></div></header>
      <section class="telemetry panel"><div class="eyebrow">LIVE TELEMETRY <span id="seq">#00000</span></div><div class="speed"><strong id="speed">0.00</strong><span>m/s</span></div><div class="metric-grid"><div><label>渲染帧率</label><b id="fps">—</b></div><div><label>往返延迟</label><b id="rtt">—</b></div><div><label>电量</label><b id="battery">—</b></div><div><label>传输延迟 ≈</label><b id="latency">—</b></div></div><div class="position"><span>WORLD / FLU</span><code id="position">X 0.00　Y 0.00　Z 0.00</code></div><div class="mode-row"><span class="dot"></span><span id="robot-mode">等待状态</span></div></section>
      <aside class="controls panel" aria-label="预览控制">
      <div class="control-tabs"><button type="button" aria-controls="view-controls" aria-pressed="true">视角与图层</button><button type="button" aria-controls="sensor-controls" aria-pressed="false">传感器</button></div>
      <div id="view-controls"><h2>跟随视角</h2><div class="camera-mode" id="camera-mode">平滑追尾</div>
      ${slider('distance', '后方距离', 2, 18, 0.5, 7, 'm')}${slider('height', '相机高度', 1, 10, 0.25, 3.5, 'm')}${slider('damping', '跟随响应', 1, 12, 0.5, 5, 's⁻¹')}
      <button id="recenter">回正视角 <kbd>R</kbd></button><div class="divider"></div><div class="eyebrow">SCENE LAYERS</div>
      ${([['subject', '主体 / 载具'], ['environment', '环境 / 点云与网格'], ['path', '规划 / 轨迹'], ['markers', '障碍物 / 调试标记']] as const).map(([key, label]) => `<label class="toggle"><span>${label}</span><input type="checkbox" data-layer="${key}" checked><span class="switch"></span></label>`).join('')}
      <div class="divider"></div><label class="toggle"><span>内置 Mock 数据</span><input id="mock" type="checkbox" checked disabled><span class="switch"></span></label><p class="control-note">外部数据接入时自动接管</p></div>
      <div id="sensor-controls" hidden></div></aside>
      <div class="world-label"><span class="crosshair">+</span><span>SIMULATION FIELD</span><small>1 GRID = 1 METER</small></div>
      <footer><div><span class="keycap">拖拽</span> 自由观察 <span class="keycap">滚轮</span> 缩放 <span class="keycap">R</span> 回正 <span class="footer-note">松开 4 秒自动回正</span></div><span id="freshness">等待数据</span></footer><div id="error" role="status" hidden></div>`;
    const sensorControls = this.root.querySelector<HTMLElement>('#sensor-controls')!;
    this.sensorPanel = new SensorPanel(sensorControls, preview.sensors);
    const tabs = this.root.querySelectorAll<HTMLButtonElement>('.control-tabs button');
    for (const tab of tabs) {
      tab.addEventListener('click', () => {
        for (const item of tabs) {
          const selected = item === tab;
          item.setAttribute('aria-pressed', String(selected));
          document.getElementById(item.getAttribute('aria-controls')!)!.hidden = !selected;
        }
        tab.closest('.controls')!.scrollTop = 0;
        if (!sensorControls.hidden) this.sensorPanel.update();
      });
    }
    for (const key of ['distance', 'height', 'damping'] as const) {
      const input = this.root.querySelector<HTMLInputElement>(`#${key}`)!;
      input.addEventListener('input', () => {
        camera.settings[key] = Number(input.value);
        this.text(`${key}-value`, `${Number(input.value).toFixed(1)} ${input.dataset.unit}`);
      });
    }
    this.root.querySelector('#recenter')!.addEventListener('click', () => camera.recenter());
    this.root.querySelectorAll<HTMLInputElement>('[data-layer]').forEach(input => input.addEventListener('change', () => {
      preview.layers[input.dataset.layer as LayerName].visible = input.checked;
    }));
    this.root.querySelector<HTMLInputElement>('#mock')!.addEventListener('change', event => {
      const input = event.target as HTMLInputElement;
      if (!client.send({ type: 'control', version: 1, mock_enabled: input.checked })) input.checked = !input.checked;
    });
  }
  private text(id: string, value: string): void { this.root.querySelector(`#${id}`)!.textContent = value; }
  update(dt: number, now: number): void {
    this.fps += (1 / Math.max(0.001, dt) - this.fps) * (1 - Math.exp(-dt * 3));
    if (now - this.lastUpdate < 150) return;
    this.lastUpdate = now;
    if (!this.root.querySelector<HTMLElement>('#sensor-controls')!.hidden) this.sensorPanel.update();
    const c = this.client, s = c.latest;
    this.text('connection', { connecting: '正在连接', connected: '实时连接', reconnecting: '正在重连', offline: '已断开' }[c.status]);
    this.root.querySelector('#connection-dot')!.classList.toggle('disconnected', c.status !== 'connected');
    this.text('fps', `${Math.round(this.fps)} FPS`); this.text('rtt', c.clockReady ? `${c.rttMs} ms` : '—');
    this.text('camera-mode', this.camera.mode);
    const mock = this.root.querySelector<HTMLInputElement>('#mock')!;
    mock.disabled = c.status !== 'connected';
    if (s) {
      mock.checked = s.mock_enabled;
      this.text('seq', `#${s.seq.toString().padStart(5, '0')}`);
      this.text('source', s.source === 'mock' ? 'MOCK WORLD' : s.source === 'external' ? 'EXTERNAL FEED' : 'IDLE');
      this.text('speed', s.state.status.speed_mps.toFixed(2));
      this.text('battery', `${s.state.status.battery_percent.toFixed(0)} %`);
      this.text('robot-mode', s.state.status.mode || '等待状态');
      this.text('position', s.state.pose.position.map((v, i) => `${'XYZ'[i]} ${v.toFixed(2)}`).join('　'));
      this.text('latency', c.clockReady ? `${Math.max(0, Date.now() + c.clockOffsetMs - s.sent_at_ms).toFixed(0)} ms` : '—');
      const age = s.received_at_ms ? Math.max(0, Date.now() + c.clockOffsetMs - s.received_at_ms) : Infinity;
      this.text('freshness', c.status !== 'connected' ? '连接中断 · 保留最后画面' : age > 1500 ? '数据源已停更 · 保留最后画面' : '● LIVE / 最新状态');
    }
    const error = this.root.querySelector<HTMLElement>('#error')!;
    error.hidden = !c.error; error.textContent = c.error;
  }
}
function slider(id: string, label: string, min: number, max: number, step: number, value: number, unit: string): string {
  return `<label class="slider"><span>${label}<output id="${id}-value">${value.toFixed(1)} ${unit}</output></span><input id="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${value}" data-unit="${unit}"></label>`;
}
