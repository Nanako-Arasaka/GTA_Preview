import type { SensorScene } from './sensor-scene';

const LABELS: Record<string, string> = {
  cam_front_rgbd: '前向 D435i',
  lidar_front_l1: '前向 L1 雷达',
  cam_left: '左侧相机',
  cam_right: '右侧相机',
  cam_rear: '后向相机',
};
const OVERLAYS: { key: keyof SensorScene['overlays']; label: string }[] = [
  { key: 'cameraRanges', label: '相机视锥' },
  { key: 'lidarRange', label: '雷达扫描范围' },
  { key: 'depthCloud', label: '深度点云' },
  { key: 'lidarCloud', label: '雷达点云' },
  { key: 'projections', label: '场景投影画面' },
];

type View = SensorScene['views'][number];

export class SensorPanel {
  private readonly list = document.createElement('div');
  private views?: SensorScene['views'];
  private refreshCards: (() => void)[] = [];

  constructor(root: HTMLElement, private sensors: SensorScene) {
    const overlays = document.createElement('div');
    overlays.className = 'sensor-overlays';
    for (const { key, label } of OVERLAYS) {
      const toggle = createToggle(label, sensors.overlays[key], enabled => sensors.setOverlay(key, enabled));
      overlays.append(toggle);
    }
    this.list.className = 'sensor-list';
    root.append(overlays, this.list);
  }

  update(): void {
    if (this.sensors.views !== this.views) {
      this.views = this.sensors.views;
      this.refreshCards = [];
      this.list.replaceChildren();
      if (!this.views.length) {
        const empty = document.createElement('p');
        empty.className = 'control-note';
        empty.textContent = '暂无传感器槽位';
        this.list.append(empty);
      }
      this.views.forEach(view => this.addCard(view));
    }
    this.refreshCards.forEach(refresh => refresh());
  }

  private addCard(view: View): void {
    const id = view.spec.sensor_id;
    const card = document.createElement('section');
    card.className = 'sensor-card';
    card.dataset.sensor = id;
    card.dataset.kind = view.spec.model.type;
    const label = LABELS[id] ?? id;
    const toggle = createToggle(label, this.sensors.enabled(id), enabled => {
      this.sensors.setEnabled(id, enabled);
      refresh();
    });
    toggle.title = id;
    const imageSlot = document.createElement('div');
    imageSlot.className = 'sensor-image';
    const status = document.createElement('span');
    status.className = 'sensor-empty';
    status.textContent = '等待数据';
    imageSlot.append(status);

    let select: HTMLSelectElement | undefined;
    if (view.rgb) {
      view.rgb.canvas.setAttribute('aria-label', `${label} RGB 画面`);
      imageSlot.append(view.rgb.canvas);
    }
    if (view.depth) {
      view.depth.canvas.setAttribute('aria-label', `${label} 深度画面`);
      imageSlot.append(view.depth.canvas);
      select = document.createElement('select');
      select.setAttribute('aria-label', `${label} 画面类型`);
      select.append(new Option('深度', 'depth'), new Option('RGB', 'rgb'));
      select.addEventListener('change', () => refresh());
    }
    const refresh = () => {
      const enabled = this.sensors.enabled(id);
      const depthMode = select?.value === 'depth';
      const ready = (depthMode ? view.depth : view.rgb)?.ready;
      imageSlot.hidden = !enabled;
      if (!view.rgb) status.textContent = view.pointCount === undefined ? '等待点云' : `${view.pointCount.toLocaleString()} 个回波点`;
      if (select) select.hidden = !enabled;
      if (view.rgb) view.rgb.canvas.hidden = depthMode || !view.rgb.ready;
      if (view.depth) view.depth.canvas.hidden = !depthMode || !view.depth.ready;
      status.hidden = !!ready;
    };
    card.append(toggle);
    if (select) card.append(select);
    card.append(imageSlot);
    this.list.append(card);
    this.refreshCards.push(refresh);
    refresh();
  }
}

function createToggle(text: string, checked: boolean, onChange: (checked: boolean) => void): HTMLLabelElement {
  const label = document.createElement('label');
  label.className = 'toggle';
  const name = document.createElement('span');
  name.textContent = text;
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  const track = document.createElement('span');
  track.className = 'switch';
  label.append(name, input, track);
  return label;
}
