import { describe, expect, test } from 'bun:test';
import { aggregateHistoricalStats, parseSessionStats } from './stats';

describe('session and historical stats', () => {
  test('computes per-session distance, speed, area, marks, collisions, gaps and aggregates history', () => {
    const ndjson = [
      JSON.stringify({
        t: 0, k: 'header', format: 'bb8-session', version: 1,
        app: { version: '0.1.1', commit: null },
        device: { name: 'BB-533B', firmware: null, batteryStart: { state: 2, voltageRaw: 825 } },
        phone: { model: null, android: null }, room: null,
        config: { streaming: { N: 40, M: 1, mask: '0', mask2: '0', pcnt: 0 }, collision: { meth: 1, xt: 50, xspd: 70, yt: 50, yspd: 70, dead: 30 }, brainParams: {} },
        ml: { mapCompleter: { modelId: null, modelVersion: null, weightsSha256: null }, exploration: { policy: 'classic', modelId: null, modelVersion: null, weightsSha256: null } },
        seed: 1,
      }),
      JSON.stringify({ t: 10, k: 'behavior', name: 'manual' }),
      JSON.stringify({ t: 100, k: 'sample', x: 0, y: 0, vx: 0, vy: 0, yaw: 0, ax: 0, ay: 0, az: 1 }),
      JSON.stringify({ t: 200, k: 'sample', x: 10, y: 0, vx: 300, vy: 0, yaw: 0, ax: 0, ay: 0, az: 1 }),
      JSON.stringify({ t: 300, k: 'sample', x: 10, y: 20, vx: 0, vy: 500, yaw: 0, ax: 0, ay: 0, az: 1 }),
      // Teleport > 0.5 m in one sample must not inflate distance.
      JSON.stringify({ t: 1000, k: 'sample', x: 110, y: 20, vx: 0, vy: 0, yaw: 0, ax: 0, ay: 0, az: 1 }),
      JSON.stringify({ t: 1050, k: 'collision', ax: 0, ay: -1, az: 0, axis: 2, magX: 0, magY: 80, speed: 50, robotTs: 1 }),
      JSON.stringify({ t: 1100, k: 'mark', label: 'Bump' }),
      JSON.stringify({ t: 1150, k: 'mark', label: 'Bump' }),
      JSON.stringify({ t: 1200, k: 'power', state: 3, voltage: 8.1 }),
      JSON.stringify({ t: 2000, k: 'footer', reason: 'user', eventCount: 9 }),
    ].join('\n');

    const stats = parseSessionStats(ndjson);
    expect(stats).not.toBeNull();
    expect(stats!.durationMs).toBe(2000);
    expect(stats!.activeDriveMs).toBe(200);
    expect(stats!.distanceM).toBe(0.3);
    expect(stats!.maxSpeedMps).toBe(0.5);
    expect(stats!.avgSpeedMps).toBe(0.4);
    expect(stats!.collisions).toBe(1);
    expect(stats!.marks).toBe(2);
    expect(stats!.markCounts).toEqual({ Bump: 2 });
    expect(stats!.modes).toEqual(['manual']);
    expect(stats!.batteryStartV).toBe(8.25);
    expect(stats!.batteryEndState).toBe(3);
    expect(stats!.rxGapCount).toBe(1);

    const history = aggregateHistoricalStats([
      { name: 'a.ndjson', label: null, startedAtMs: 1000, durationMs: 2000, eventCount: 9, bytes: 1000, stats },
      { name: 'b.ndjson', label: null, startedAtMs: 2000, durationMs: 5000, eventCount: 20, bytes: 2500, stats: {
        ...stats!, durationMs: 5000, activeDriveMs: 800, distanceM: 1.7, maxSpeedMps: 0.75, avgSpeedMps: 0.5, collisions: 2, marks: 1,
      } },
    ]);
    expect(history.sessionCount).toBe(2);
    expect(history.totalDurationMs).toBe(7000);
    expect(history.totalDistanceM).toBe(2);
    expect(history.topSpeedMps).toBe(0.75);
    expect(history.avgSpeedMps).toBe(0.48);
    expect(history.totalCollisions).toBe(3);
    expect(history.totalMarks).toBe(3);
    expect(history.longestDurationMs).toBe(5000);
    expect(history.farthestDistanceM).toBe(1.7);
    expect(history.totalBytes).toBe(3500);
  });
});
