import type { CollisionEvent, PacketTrace, SensorSample } from '../controller';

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
  }
}
