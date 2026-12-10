import type { CollisionEvent, PacketTrace, PowerState, SensorSample } from '../controller';
import type { SessionStats } from '../recorder/schema';
import { SessionStatsAccumulator } from '../recorder/stats';

const PACKET_HISTORY_SIZE = 40;

export type DiagnosticsSnapshot = {
  recentPackets: readonly PacketTrace[];
  avgLatencyMs: number | null;
  errorCount: number;
};

export class Telemetry {
  latestSample: SensorSample | null = null;
  lastSampleAtMs: number | null = null;
  lastCollision: CollisionEvent | null = null;
  collisionCount = 0;
  errorCount = 0;
  private readonly packets: PacketTrace[] = [];
  private nextPacket = 0;
  private readonly latencies: number[] = [];
  private nextLatency = 0;
  private latencySum = 0;
  private cachedDiagnostics?: DiagnosticsSnapshot;
  private readonly stats = new SessionStatsAccumulator();
  private sessionActive = false;

  startSession(atMs: number, battery: PowerState | null): void {
    this.stats.reset(atMs);
    this.sessionActive = true;
    this.stats.onBehavior('manual', atMs);
    if (battery) this.stats.onBattery(battery.state, battery.voltage, atMs);
  }

  recordSample(sample: SensorSample, atMs: number): void {
    this.latestSample = sample;
    this.lastSampleAtMs = atMs;
    if (this.sessionActive) {
      this.stats.onSample({
        x: sample.locatorX ?? null,
        y: sample.locatorY ?? null,
        vx: sample.vx ?? null,
        vy: sample.vy ?? null,
      }, atMs);
    }
  }

  recordCollision(event: CollisionEvent): void {
    this.lastCollision = event;
    this.collisionCount++;
    if (this.sessionActive) this.stats.onCollision(event.receivedAtMs);
  }

  recordMark(label: string, atMs: number): void {
    if (this.sessionActive) this.stats.onMark(label, atMs);
  }

  recordBehavior(name: string, atMs: number): void {
    if (this.sessionActive) this.stats.onBehavior(name, atMs);
  }

  recordPower(state: number, voltage: number | null, atMs: number): void {
    if (this.sessionActive) this.stats.onBattery(state, voltage, atMs);
  }

  liveStats(nowMs: number): SessionStats | null {
    return this.sessionActive ? this.stats.snapshot(nowMs) : null;
  }

  addPacket(packet: PacketTrace): void {
    this.packets[this.nextPacket] = packet;
    this.nextPacket = (this.nextPacket + 1) % PACKET_HISTORY_SIZE;
    if (packet.rttMs !== undefined) {
      this.latencySum += packet.rttMs - (this.latencies[this.nextLatency] ?? 0);
      this.latencies[this.nextLatency] = packet.rttMs;
      this.nextLatency = (this.nextLatency + 1) % PACKET_HISTORY_SIZE;
    }
    this.cachedDiagnostics = undefined;
  }

  diagnostics(): DiagnosticsSnapshot {
    if (this.cachedDiagnostics?.errorCount === this.errorCount) return this.cachedDiagnostics;
    const packets = this.packets.length < PACKET_HISTORY_SIZE ? this.packets.slice()
      : this.packets.slice(this.nextPacket).concat(this.packets.slice(0, this.nextPacket));
    this.cachedDiagnostics = {
      recentPackets: packets,
      avgLatencyMs: this.latencies.length ? this.latencySum / this.latencies.length : null,
      errorCount: this.errorCount,
    };
    return this.cachedDiagnostics;
  }

  clearSensors(): void {
    this.latestSample = null;
    this.lastSampleAtMs = null;
    this.lastCollision = null;
    this.collisionCount = 0;
    this.sessionActive = false;
    this.stats.reset();
  }
}
