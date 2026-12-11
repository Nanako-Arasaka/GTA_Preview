import type { StreamClient } from './network';
import type { ChaseFrame } from './protocol';

const sourceLabels: Record<ChaseFrame['frame']['source'], string> = {
  model: '模型实时输出',
  replay: '文件回放',
  simulation: '模拟参考',
};
const staleAfterMs = 2000;

export class ChaseView {
  active = false;
  private readonly viewport = document.querySelector<HTMLCanvasElement>('#viewport')!;
  private readonly section = document.querySelector<HTMLElement>('#chase-view')!;
  private readonly canvas = document.querySelector<HTMLCanvasElement>('#chase-video')!;
  private readonly context = this.canvas.getContext('2d')!;
  private readonly empty = document.querySelector<HTMLElement>('#chase-empty')!;
  private readonly status = document.querySelector<HTMLElement>('#chase-status')!;
  private readonly source = document.querySelector<HTMLElement>('#chase-source')!;
  private readonly detail = document.querySelector<HTMLElement>('#chase-detail')!;
  private readonly showScene = document.querySelector<HTMLButtonElement>('#show-scene')!;
  private readonly showChase = document.querySelector<HTMLButtonElement>('#show-chase')!;
  private attempted?: ChaseFrame;
  private displayed?: ChaseFrame;
  private displayedAt = 0;
  private pending = false;
  private lastStatus = 0;
  private decodeFailed = false;
  private ages: number[] = [];
  private generation = -1;

  constructor(private readonly client: StreamClient, startOnChase: boolean) {
    this.showScene.addEventListener('click', () => this.setActive(false));
    this.showChase.addEventListener('click', () => this.setActive(true));
    this.setActive(startOnChase);
  }

  disableScene(): void {
    this.showScene.disabled = true;
    this.setActive(true);
  }

  private setActive(active: boolean): void {
    this.active = active;
    this.viewport.hidden = active;
    this.section.hidden = !active;
    document.body.classList.toggle('chase-mode', active);
    this.showChase.setAttribute('aria-pressed', String(active));
    this.showScene.setAttribute('aria-pressed', String(!active));
  }

  update(now: number): void {
    const latest = this.client.chaseFrame;
    const reconnected = this.client.generation !== this.generation;
    this.generation = this.client.generation;
    if (reconnected || (this.displayed && (!latest || !sameSource(this.displayed, latest)))) {
      this.displayed = undefined;
      this.decodeFailed = false;
      this.ages = [];
      this.canvas.hidden = true;
      this.empty.hidden = false;
    }
    if (!latest) this.decodeFailed = false;
    if (!this.active) return;
    if (latest && latest !== this.attempted && !this.pending) {
      this.attempted = latest;
      void this.decode(latest, this.client.generation, this.client.chaseReceivedAt);
    }
    if (now - this.lastStatus < 150) return;
    this.lastStatus = now;
    const frame = this.displayed?.frame;
    const failed = this.decodeFailed ? '最新帧解码失败' : '';
    this.status.hidden = !frame && !failed;
    this.source.textContent = frame ? sourceLabels[frame.source] : '追尾视频';
    const info = frame ? [frame.provider, `${frame.width} × ${frame.height}`] : [];
    if (this.ages.length) {
      const sorted = [...this.ages].sort((a, b) => a - b);
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
      info.push(`采集至绘制 P95 ≈ ${p95} ms`);
    }
    const serverAge = this.displayed && this.client.clockReady
      ? Date.now() + this.client.clockOffsetMs - this.displayed.received_at_ms : 0;
    if (this.displayed && (Math.max(now - this.displayedAt, serverAge) > staleAfterMs ||
        this.client.status !== 'connected')) {
      info.push('已停更 · 保留最后帧');
    }
    if (failed) info.push(failed);
    this.detail.textContent = info.join('  /  ');
  }

  private async decode(packet: ChaseFrame, generation: number, arrivedAt: number): Promise<void> {
    this.pending = true;
    try {
      const { frame } = packet;
      const data = Uint8Array.from(atob(frame.jpeg_b64), character => character.charCodeAt(0));
      const image = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }));
      try {
        const latest = this.client.chaseFrame;
        if (generation !== this.client.generation || !latest || !sameSource(packet, latest)) return;
        if (image.width !== frame.width || image.height !== frame.height) throw new Error('图像尺寸错误');
        if (this.canvas.width !== image.width) this.canvas.width = image.width;
        if (this.canvas.height !== image.height) this.canvas.height = image.height;
        this.context.drawImage(image, 0, 0);
        this.displayed = packet;
        this.displayedAt = arrivedAt;
        this.decodeFailed = false;
        this.canvas.hidden = false;
        this.empty.hidden = true;
        if (frame.source === 'model' && frame.capture_timestamp_ms !== undefined && this.client.clockReady) {
          const age = Math.round(Date.now() + this.client.clockOffsetMs - frame.capture_timestamp_ms);
          if (age >= 0) {
            if (this.ages.length >= 120) this.ages.shift();
            this.ages.push(age);
          }
        }
      } finally {
        image.close();
      }
    } catch {
      if (generation === this.client.generation && this.client.chaseFrame &&
          sameSource(packet, this.client.chaseFrame)) this.decodeFailed = true;
    } finally {
      this.pending = false;
    }
  }
}

function sameSource(a: ChaseFrame, b: ChaseFrame): boolean {
  return a.frame.source === b.frame.source && a.frame.provider === b.frame.provider
    && a.frame.sensor_epoch === b.frame.sensor_epoch;
}
