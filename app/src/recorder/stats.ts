import type { SessionEvent, SessionHeader, SessionLine, SessionStats, SessionSummary } from './schema';

const MOVING_SPEED_MPS = 0.03;
const MAX_STEP_M = 0.5;
const RX_GAP_MS = 500;
const VOLTAGE_SCALE = 100;

export type HistoricalStats = Readonly<{
  sessionCount: number;
  sessionsWithStats: number;
  totalDurationMs: number;
  totalActiveDriveMs: number;
  totalDistanceM: number;
  topSpeedMps: number;
  avgSpeedMps: number;
  totalCollisions: number;
  totalMarks: number;
  longestDurationMs: number;
  farthestDistanceM: number;
  totalBytes: number;
}>;

/**
 * Pure incremental stats tracker shared by live telemetry, the recorder footer, and NDJSON replay.
 * Receives timestamps as parameters (no Date.now()).
 */
export class SessionStatsAccumulator {
  private startedAtMs: number | null = null;
  private lastAtMs: number | null = null;
  private lastSampleAtMs: number | null = null;
  private lastPosCm: { x: number; y: number } | null = null;
  private minX = Infinity;
  private maxX = -Infinity;
  private minY = Infinity;
  private maxY = -Infinity;
  private distanceM = 0;
  private activeDriveMs = 0;
  private maxSpeedMps = 0;
  private movingSpeedSum = 0;
  private movingSamples = 0;
  private collisions = 0;
  private marks = 0;
  private readonly markCounts: Record<string, number> = {};
  private readonly modes = new Set<string>();
  private batteryStartV: number | null = null;
  private batteryEndState: number | null = null;
  private sampleCount = 0;
  private rxGapCount = 0;

  reset(startedAtMs?: number): void {
    this.startedAtMs = startedAtMs ?? null;
    this.lastAtMs = startedAtMs ?? null;
    this.lastSampleAtMs = null;
    this.lastPosCm = null;
    this.minX = Infinity;
    this.maxX = -Infinity;
    this.minY = Infinity;
    this.maxY = -Infinity;
    this.distanceM = 0;
    this.activeDriveMs = 0;
    this.maxSpeedMps = 0;
    this.movingSpeedSum = 0;
    this.movingSamples = 0;
    this.collisions = 0;
    this.marks = 0;
    for (const key of Object.keys(this.markCounts)) delete this.markCounts[key];
    this.modes.clear();
    this.batteryStartV = null;
    this.batteryEndState = null;
    this.sampleCount = 0;
    this.rxGapCount = 0;
  }

  onHeader(header: SessionHeader): void {
    const start = header.device.batteryStart;
    if (start) {
      this.batteryStartV = start.voltageRaw / VOLTAGE_SCALE;
      this.batteryEndState = start.state;
    }
    this.touch(header.t);
  }

  onBattery(state: number, voltage: number | null, atMs: number): void {
    if (this.batteryStartV === null && voltage !== null) this.batteryStartV = voltage;
    this.batteryEndState = state;
    this.touch(atMs);
  }

  onBehavior(name: string, atMs: number): void {
    const clean = name.split(':')[0]?.trim();
    if (clean) this.modes.add(clean);
    this.touch(atMs);
  }

  onSample(
    sample: { x?: number | null; y?: number | null; vx?: number | null; vy?: number | null },
    atMs: number,
  ): void {
    this.touch(atMs);
    const dtMs = this.lastSampleAtMs === null ? 0 : Math.max(0, atMs - this.lastSampleAtMs);
    if (this.lastSampleAtMs !== null && dtMs > RX_GAP_MS) this.rxGapCount++;
    this.lastSampleAtMs = atMs;
    this.sampleCount++;

    if (typeof sample.x === 'number' && typeof sample.y === 'number') {
      if (this.lastPosCm !== null) {
        const stepM = Math.hypot(sample.x - this.lastPosCm.x, sample.y - this.lastPosCm.y) / 100;
        if (stepM <= MAX_STEP_M) this.distanceM += stepM;
      }
      this.lastPosCm = { x: sample.x, y: sample.y };
      if (sample.x < this.minX) this.minX = sample.x;
      if (sample.x > this.maxX) this.maxX = sample.x;
      if (sample.y < this.minY) this.minY = sample.y;
      if (sample.y > this.maxY) this.maxY = sample.y;
    }

    if (typeof sample.vx === 'number' && typeof sample.vy === 'number') {
      const speedMps = Math.hypot(sample.vx, sample.vy) / 1000;
      if (speedMps > this.maxSpeedMps) this.maxSpeedMps = speedMps;
      if (speedMps >= MOVING_SPEED_MPS) {
        this.movingSpeedSum += speedMps;
        this.movingSamples++;
        this.activeDriveMs += Math.min(dtMs, RX_GAP_MS);
      }
    }
  }

  onCollision(atMs: number): void {
    this.collisions++;
    this.touch(atMs);
  }

  onMark(label: string, atMs: number): void {
    const key = label.trim();
    if (!key) return;
    this.marks++;
    this.markCounts[key] = (this.markCounts[key] ?? 0) + 1;
    this.touch(atMs);
  }

  onEvent(event: SessionEvent, atMs: number): void {
    switch (event.k) {
      case 'sample':
        this.onSample(event, atMs);
        break;
      case 'collision':
        this.onCollision(atMs);
        break;
      case 'mark':
        this.onMark(event.label, atMs);
        break;
      case 'behavior':
        this.onBehavior(event.name, atMs);
        break;
      case 'power':
        this.onBattery(event.state, event.voltage, atMs);
        break;
      default:
        this.touch(atMs);
        break;
    }
  }

  snapshot(nowMs?: number): SessionStats {
    const endMs = nowMs !== undefined ? Math.max(nowMs, this.lastAtMs ?? nowMs) : (this.lastAtMs ?? 0);
    const startMs = this.startedAtMs ?? 0;
    const durationMs = this.startedAtMs === null && this.lastAtMs === null ? 0 : Math.max(0, Math.round(endMs - startMs));
    const hasArea = Number.isFinite(this.minX) && Number.isFinite(this.minY);
    return {
      durationMs,
      activeDriveMs: Math.round(this.activeDriveMs),
      distanceM: round(this.distanceM, 2),
      maxSpeedMps: round(this.maxSpeedMps, 2),
      avgSpeedMps: this.movingSamples > 0 ? round(this.movingSpeedSum / this.movingSamples, 2) : 0,
      collisions: this.collisions,
      marks: this.marks,
      markCounts: { ...this.markCounts },
      modes: Array.from(this.modes),
      areaWidthM: hasArea ? round((this.maxX - this.minX) / 100, 2) : 0,
      areaHeightM: hasArea ? round((this.maxY - this.minY) / 100, 2) : 0,
      batteryStartV: this.batteryStartV !== null ? round(this.batteryStartV, 2) : null,
      batteryEndState: this.batteryEndState,
      sampleCount: this.sampleCount,
      rxGapCount: this.rxGapCount,
    };
  }

  private touch(atMs: number): void {
    if (this.startedAtMs === null) this.startedAtMs = atMs;
    if (this.lastAtMs === null || atMs > this.lastAtMs) this.lastAtMs = atMs;
  }
}

export function parseSessionStats(ndjson: string): SessionStats | null {
  const accumulator = new SessionStatsAccumulator();
  let sawAny = false;
  let footerTime: number | undefined;
  let start = 0;
  while (start < ndjson.length) {
    let end = ndjson.indexOf('\n', start);
    if (end < 0) end = ndjson.length;
    const raw = ndjson.slice(start, end).trim();
    start = end + 1;
    if (!raw) continue;
    let parsed: SessionLine;
    try {
      parsed = JSON.parse(raw) as SessionLine;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.t !== 'number') continue;
    sawAny = true;
    if (parsed.k === 'header') accumulator.onHeader(parsed);
    else if (parsed.k === 'footer') footerTime = parsed.t;
    else accumulator.onEvent(parsed, parsed.t);
  }
  return sawAny ? accumulator.snapshot(footerTime) : null;
}

export function isSessionStats(value: unknown): value is SessionStats {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.durationMs === 'number' &&
    typeof candidate.activeDriveMs === 'number' &&
    typeof candidate.distanceM === 'number' &&
    typeof candidate.maxSpeedMps === 'number' &&
    typeof candidate.avgSpeedMps === 'number' &&
    typeof candidate.collisions === 'number' &&
    typeof candidate.marks === 'number' &&
    typeof candidate.areaWidthM === 'number' &&
    typeof candidate.areaHeightM === 'number' &&
    typeof candidate.sampleCount === 'number' &&
    typeof candidate.rxGapCount === 'number' &&
    Array.isArray(candidate.modes) &&
    typeof candidate.markCounts === 'object' && candidate.markCounts !== null;
}

export function aggregateHistoricalStats(sessions: readonly SessionSummary[]): HistoricalStats {
  let sessionsWithStats = 0;
  let totalDurationMs = 0;
  let totalActiveDriveMs = 0;
  let totalDistanceM = 0;
  let topSpeedMps = 0;
  let weightedSpeedSum = 0;
  let speedWeightMs = 0;
  let totalCollisions = 0;
  let totalMarks = 0;
  let longestDurationMs = 0;
  let farthestDistanceM = 0;
  let totalBytes = 0;

  for (const session of sessions) {
    totalBytes += session.bytes;
    const stats = session.stats;
    const durationMs = stats?.durationMs ?? session.durationMs ?? 0;
    totalDurationMs += durationMs;
    if (durationMs > longestDurationMs) longestDurationMs = durationMs;
    if (!stats) continue;

    sessionsWithStats++;
    totalActiveDriveMs += stats.activeDriveMs;
    totalDistanceM += stats.distanceM;
    if (stats.maxSpeedMps > topSpeedMps) topSpeedMps = stats.maxSpeedMps;
    if (stats.distanceM > farthestDistanceM) farthestDistanceM = stats.distanceM;
    if (stats.activeDriveMs > 0 && stats.avgSpeedMps > 0) {
      weightedSpeedSum += stats.avgSpeedMps * stats.activeDriveMs;
      speedWeightMs += stats.activeDriveMs;
    }
    totalCollisions += stats.collisions;
    totalMarks += stats.marks;
  }

  return {
    sessionCount: sessions.length,
    sessionsWithStats,
    totalDurationMs,
    totalActiveDriveMs,
    totalDistanceM: round(totalDistanceM, 2),
    topSpeedMps: round(topSpeedMps, 2),
    avgSpeedMps: speedWeightMs > 0 ? round(weightedSpeedSum / speedWeightMs, 2) : 0,
    totalCollisions,
    totalMarks,
    longestDurationMs,
    farthestDistanceM: round(farthestDistanceM, 2),
    totalBytes,
  };
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
