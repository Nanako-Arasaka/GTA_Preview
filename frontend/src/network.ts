import { chaseFrameSchema, sensorFrameSchema, snapshotSchema } from './protocol';
import type { ChaseFrame, SensorFrame, Snapshot } from './protocol';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'offline';
export class StreamClient {
  status: ConnectionState = 'connecting';
  error = '';
  rttMs = 0;
  receivedAt = 0;
  clockOffsetMs = 0;
  clockReady = false;
  latest?: Snapshot;
  chaseFrame?: ChaseFrame;
  chaseReceivedAt = 0;
  readonly sensorFrames = new Map<string, SensorFrame>();
  generation = 0;
  private socket?: WebSocket;
  private retry?: number;
  private failures = 0;
  private stopped = false;
  private lastMessageAt = 0;
  private heartbeat = window.setInterval(() => this.ping(), 2000);

  constructor(readonly url: string) { this.connect(); }
  private connect(): void {
    if (this.stopped) return;
    this.status = this.failures ? 'reconnecting' : 'connecting';
    this.lastMessageAt = performance.now();
    const ws = this.socket = new WebSocket(this.url);
    ws.onopen = () => {
      this.status = 'connected'; this.error = ''; this.failures = 0;
      this.latest = undefined; this.clockReady = false; this.generation++;
      this.sensorFrames.clear();
      this.chaseFrame = undefined;
      this.lastMessageAt = performance.now(); this.ping();
    };
    ws.onmessage = event => {
      this.lastMessageAt = performance.now();
      try {
        const message: unknown = JSON.parse(String(event.data));
        if (typeof message !== 'object' || !message) throw new Error('消息必须是对象');
        const envelope = message as Record<string, unknown>;
        if (envelope.type === 'snapshot') {
          const snapshot = snapshotSchema.parse(message);
          if (snapshot.sensors?.epoch !== this.latest?.sensors?.epoch) this.sensorFrames.clear();
          const epoch = this.chaseFrame?.frame.sensor_epoch;
          if (epoch !== undefined && epoch !== snapshot.sensors?.epoch) this.chaseFrame = undefined;
          this.latest = snapshot;
          this.receivedAt = performance.now(); this.error = '';
        } else if (envelope.type === 'sensor_frame') {
          const data = sensorFrameSchema.parse(message);
          const config = this.latest?.sensors;
          const id = data.frame.sensor_id;
          if (config?.epoch === data.epoch && config.slots.some(slot => slot.sensor_id === id) &&
              data.seq > (this.sensorFrames.get(id)?.seq ?? -1)) {
            this.sensorFrames.set(id, data);
          }
        } else if (envelope.type === 'chase_frame') {
          const data = chaseFrameSchema.parse(message);
          const epoch = data.frame.sensor_epoch;
          if ((epoch === undefined || epoch === this.latest?.sensors?.epoch) &&
              data.seq > (this.chaseFrame?.seq ?? -1)) {
            this.chaseFrame = data;
            this.chaseReceivedAt = performance.now();
          }
        } else if (envelope.type === 'heartbeat' && typeof envelope.client_time_ms === 'number' && typeof envelope.server_time_ms === 'number') {
          this.rttMs = Math.max(0, Date.now() - envelope.client_time_ms);
          this.clockOffsetMs = envelope.server_time_ms - (envelope.client_time_ms + this.rttMs / 2);
          this.clockReady = true;
        } else if (envelope.type === 'error') this.error = String(envelope.message);
      } catch (error) {
        this.error = `协议错误：${error instanceof Error ? error.message.slice(0, 160) : '未知消息'}`;
      }
    };
    ws.onerror = () => { this.error = '连接失败，请检查后端服务'; };
    ws.onclose = () => {
      this.status = this.stopped ? 'offline' : 'reconnecting';
      if (!this.stopped) {
        const delay = Math.min(10_000, 500 * 2 ** Math.min(this.failures++, 5)) * (0.8 + Math.random() * 0.4);
        this.retry = window.setTimeout(() => this.connect(), delay);
      }
    };
  }
  private ping(): void {
    if (this.socket && performance.now() - this.lastMessageAt > 10_000) {
      // Also abort a stuck handshake. onclose schedules the next attempt.
      this.socket.close(); return;
    }
    this.send({ type: 'heartbeat', client_time_ms: Date.now() });
  }
  send(message: unknown): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message)); return true;
  }
  close(): void {
    this.stopped = true; clearInterval(this.heartbeat); clearTimeout(this.retry); this.socket?.close();
  }
}
