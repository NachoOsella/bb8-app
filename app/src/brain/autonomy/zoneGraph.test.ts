import { expect, test } from 'bun:test';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { CostMap } from '../planning/CostMap';
import { PassageTracker } from './PassageTracker';
import { ZoneGraph } from './ZoneGraph';

function paintRect(grid: ChunkedGrid, x0: number, y0: number, x1: number, y1: number, delta: number): void {
  const res = grid.res;
  const i0 = Math.floor(x0 / res);
  const i1 = Math.floor(x1 / res);
  const j0 = Math.floor(y0 / res);
  const j1 = Math.floor(y1 / res);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      grid.add(i, j, delta);
    }
  }
}

test('two rooms with two doors keep 2 distinct edges, canonicalize reverse observations, and reroute via Dijkstra when blocked', () => {
  const graph = new ZoneGraph({ homeAnchor: { x: 0, y: 0 } });
  const regB = graph.registerZone({ x: 2.0, y: 0 }, 1_000, { entered: true });
  expect(regB.created).toBe(true);
  const zoneB = regB.zone!.id;

  // Door 1 (shorter direct path at y = 0) and Door 2 (longer path at y = 1.8) between the same two zones.
  const d1 = graph.upsertPassage({
    center: { x: 1.0, y: 0.0 },
    normal: { x: 1, y: 0 },
    spanM: 0.6,
    zoneA: 0,
    zoneB,
    nowMs: 1_100,
  });
  const d2 = graph.upsertPassage({
    center: { x: 1.0, y: 1.8 },
    normal: { x: 1, y: 0 },
    spanM: 0.6,
    zoneA: 0,
    zoneB,
    nowMs: 1_200,
  });
  expect(d1.created).toBe(true);
  expect(d2.created).toBe(true);
  expect(d1.passage.id).not.toBe(d2.passage.id);

  // Observing Door 1 from side B -> A (inverted normal, swapped zones) matches without duplicating.
  const reverseObs = graph.upsertPassage({
    center: { x: 1.02, y: -0.02 },
    normal: { x: -1, y: 0 },
    spanM: 0.58,
    zoneA: zoneB,
    zoneB: 0,
    nowMs: 1_300,
  });
  expect(reverseObs.created).toBe(false);
  expect(reverseObs.flipped).toBe(true);
  expect(reverseObs.passage.id).toBe(d1.passage.id);
  expect(graph.passages.getPassagesBetween(0, zoneB).length).toBe(2);

  // Weighted Dijkstra returns up to 2 distinct passage routes, preferring the shorter door first.
  const initialRoutes = graph.planZoneRoute(0, zoneB, { nowMs: 1_400 });
  expect(initialRoutes.length).toBe(2);
  expect(initialRoutes[0]!.passageIds).toEqual([d1.passage.id]);
  expect(initialRoutes[1]!.passageIds).toEqual([d2.passage.id]);
  expect(initialRoutes[0]!.weightedCost).toBeLessThan(initialRoutes[1]!.weightedCost);

  // Blocking the shorter door routes via the alternate door.
  expect(graph.markPassageBlocked(d1.passage.id, 1_500)).toBe(true);
  const rerouted = graph.planZoneRoute(0, zoneB, { nowMs: 2_000 });
  expect(rerouted.length).toBe(1);
  expect(rerouted[0]!.passageIds).toEqual([d2.passage.id]);

  // Reactivating on fresh positive evidence restores priority to the shorter door.
  expect(graph.reactivatePassage(d1.passage.id, 3_000)).toBe(true);
  const restored = graph.planZoneRoute(0, zoneB, { nowMs: 3_100 });
  expect(restored.length).toBe(2);
  expect(restored[0]!.passageIds).toEqual([d1.passage.id]);
});

test('U-shaped corridor does not merge arms across a wall, 6m open room does not fragment, and CostMap is never mutated', () => {
  // 1. U-shaped corridor: Arm 1 at x in [-0.25, 0.25], Arm 2 at x in [0.55, 1.05],
  //    solid dividing wall at x in [0.30, 0.50] for y in [-0.2, 2.0], connected bend at y in [2.05, 2.55].
  const uGrid = new ChunkedGrid(0);
  paintRect(uGrid, -0.25, -0.20, 0.25, 2.55, -1.6);
  paintRect(uGrid, 0.55, -0.20, 1.05, 2.55, -1.6);
  paintRect(uGrid, -0.25, 2.05, 1.05, 2.55, -1.6);
  paintRect(uGrid, 0.30, -0.20, 0.50, 2.00, 3.0);
  const uCostMap = new CostMap(uGrid);
  const beforeSnap = uGrid.exportSnapshot(undefined, true);

  const uGraph = new ZoneGraph({ homeAnchor: { x: 0.0, y: 0.1 } });
  // Opposite end is only 0.8m away in Euclidean distance (< old 1.4m radius), but ~4.8m geodesically around the U.
  const arm2 = uGraph.registerZone({ x: 0.80, y: 0.1 }, 1_000, { costMap: uCostMap, entered: true });
  expect(arm2.created).toBe(true);
  expect(arm2.zone!.id).not.toBe(0);

  uGraph.syncConnectivity(uCostMap);
  expect(uGraph.assignPoint({ x: 0.0, y: 0.4 }, uCostMap).zoneId).toBe(0);
  expect(uGraph.assignPoint({ x: 0.80, y: 0.4 }, uCostMap).zoneId).toBe(arm2.zone!.id);

  // CostMap / ChunkedGrid must remain strictly untouched.
  const afterSnap = uGrid.exportSnapshot(undefined, true);
  expect(afterSnap.chunks.map(c => [c.key, c.revision])).toEqual(
    beforeSnap.chunks.map(c => [c.key, c.revision]),
  );

  // 2. Large 6m open room without partitions must stay one single zone despite exceeding 1.4m.
  const openGrid = new ChunkedGrid(0);
  paintRect(openGrid, -0.2, -0.5, 6.2, 0.9, -1.6);
  const openCostMap = new CostMap(openGrid);
  const openGraph = new ZoneGraph({ homeAnchor: { x: 0.2, y: 0.2 } });
  const farEnd = openGraph.registerZone({ x: 5.6, y: 0.2 }, 1_000, { costMap: openCostMap, entered: true });
  expect(farEnd.created).toBe(false);
  expect(farEnd.zone!.id).toBe(0);
  expect(openGraph.allZones.length).toBe(1);

  // 3. Bounded memory records saturation instead of inventing fake connections when protected slots fill.
  const capped = new ZoneGraph({ maxZones: 2, homeAnchor: { x: 0, y: 0 } });
  const z1 = capped.registerZone({ x: 3.0, y: 0 }, 1_000, { entered: true, protected: true });
  expect(z1.created).toBe(true);
  const z2 = capped.registerZone({ x: 6.0, y: 0 }, 1_100, { entered: true });
  expect(z2.zone).toBeNull();
  expect(z2.saturated).toBe(true);
  expect(capped.saturated).toBe(true);
  expect(capped.allZones.length).toBe(2);
});

test('crossing a door 5 times and oscillating across the threshold keeps one passage identity and avoids duplicate zones', () => {
  const graph = new ZoneGraph({ homeAnchor: { x: 0, y: 0 } });
  const { passage } = graph.upsertPassage({
    center: { x: 1.0, y: 0.0 },
    normal: { x: 1, y: 0 },
    spanM: 0.60,
    zoneA: 0,
    zoneB: null,
    nowMs: 0,
  });

  let tMs = 100;
  let confirmedCrossings = 0;

  const driveAlongX = (xs: readonly number[], y = 0): void => {
    for (const x of xs) {
      const res = graph.observePose({ x, y }, tMs);
      confirmedCrossings += res.crossings.length;
      tMs += 200;
    }
  };

  // Start stably on side A, then oscillate across the threshold plane -> 0 crossings.
  driveAlongX([0.70, 0.85, 0.96, 1.04, 0.95, 1.05, 0.96, 1.08, 0.94, 1.13, 0.90, 0.75]);
  expect(confirmedCrossings).toBe(0);

  // Cross 5 full times: A->B, B->A, A->B, B->A, A->B.
  const forward = [0.75, 0.90, 1.00, 1.08, 1.16, 1.25];
  const backward = [1.25, 1.10, 1.00, 0.92, 0.84, 0.75];
  driveAlongX(forward);
  driveAlongX(backward);
  driveAlongX(forward);
  driveAlongX(backward);
  driveAlongX(forward);

  expect(confirmedCrossings).toBe(5);
  expect(graph.passages.getPassages().length).toBe(1);
  const updated = graph.passages.getPassage(passage.id)!;
  expect(updated.traversalsAB).toBe(3);
  expect(updated.traversalsBA).toBe(2);
  expect(updated.state).toBe('verified');
  // Exactly 2 zones (home zone 0 + far zone 1), never spurious duplicate zones.
  expect(graph.allZones.length).toBe(2);
  const farZoneId = updated.b!;
  expect(farZoneId).toBe(1);

  // Crossing outside the traversable half-span (0.30 - 0.035 - 0.02 = 0.245m) does not fire a crossing.
  const beforeOutside = confirmedCrossings;
  driveAlongX([1.25, 1.10, 0.95, 0.80, 0.70], 0.27);
  expect(confirmedCrossings).toBe(beforeOutside);

  // Zone exhaustion requires repeated zero-objective evals + meaningful work; cooldowns block exhaustion; new opening reactivates.
  const farZone = graph.getZone(farZoneId)!;
  expect(farZone.workDone.distinctSectors).toBeLessThan(3);
  // Crossing in and immediately turning back without visiting 3 distinct sectors cannot mark exhausted.
  graph.evaluateZones({ nowMs: tMs + 10_000, frontiers: [] });
  graph.evaluateZones({ nowMs: tMs + 11_000, frontiers: [] });
  graph.evaluateZones({ nowMs: tMs + 12_000, frontiers: [] });
  expect(farZone.state).not.toBe('exhausted');

  // Record meaningful interior exploration across >= 3 distinct spatial sectors.
  graph.recordVisit({ x: 1.3, y: 0.0 }, tMs + 12_500, undefined, farZoneId);
  graph.recordVisit({ x: 1.8, y: 0.0 }, tMs + 12_600, undefined, farZoneId);
  graph.recordVisit({ x: 1.8, y: 0.5 }, tMs + 12_700, undefined, farZoneId);
  expect(graph.hasMeaningfulWork(farZoneId)).toBe(true);

  // Cooldown target keeps the zone uncertain instead of exhausted.
  graph.evaluateZones({
    nowMs: tMs + 20_000,
    frontiers: [],
    cooldownTargets: [{ x: 1.7, y: 0.4 }],
  });
  expect(farZone.state).toBe('uncertain');

  // Repeated evaluations with zero objectives & quiet period mark exhausted.
  graph.evaluateZones({ nowMs: tMs + 21_000, frontiers: [] });
  graph.evaluateZones({ nowMs: tMs + 22_000, frontiers: [] });
  expect(farZone.state).not.toBe('exhausted');
  graph.evaluateZones({ nowMs: tMs + 23_000, frontiers: [] });
  expect(farZone.state).toBe('exhausted');

  // Discovering a new opening immediately reactivates the exhausted zone.
  expect(graph.notifyNewOpening(farZoneId, tMs + 24_000)).toBe(true);
  expect(farZone.state).not.toBe('exhausted');
});

test('epoch change, telemetry gaps, and impossible pose jumps reject crossing inference and invalidate stale routes', () => {
  const tracker = new PassageTracker({}, 0);
  const graph = new ZoneGraph({ homeAnchor: { x: 0, y: 0 } }, tracker, 0);
  const regB = graph.registerZone({ x: 2.0, y: 0 }, 100, { entered: true });
  const zoneB = regB.zone!.id;
  graph.upsertPassage({
    center: { x: 1.0, y: 0 },
    normal: { x: 1, y: 0 },
    spanM: 0.6,
    zoneA: 0,
    zoneB,
    nowMs: 100,
  });
  expect(graph.planZoneRoute(0, zoneB, { nowMs: 200 }).length).toBe(1);

  // Seed stable side on A.
  expect(graph.observePose({ x: 0.75, y: 0 }, 200).crossings.length).toBe(0);

  // 1. Telemetry time gap (> 1500ms) rejects crossing and reports ambiguous.
  const gapRes = graph.observePose({ x: 1.25, y: 0 }, 3_500);
  expect(gapRes.crossings.length).toBe(0);
  expect(gapRes.ambiguous.length).toBe(1);
  expect(gapRes.ambiguous[0]!.reason).toBe('time-gap');

  // 2. Physically impossible pose jump rejects crossing and reports ambiguous.
  expect(graph.observePose({ x: 1.25, y: 0 }, 3_700).crossings.length).toBe(0);
  const jumpRes = graph.observePose({ x: 0.55, y: 0 }, 3_800);
  expect(jumpRes.crossings.length).toBe(0);
  expect(jumpRes.ambiguous.length).toBe(1);
  expect(jumpRes.ambiguous[0]!.reason).toBe('pose-jump');

  // 3. Epoch change rejects cross-epoch crossing inference and invalidates prior routes/passages.
  expect(graph.observePose({ x: 0.70, y: 0 }, 4_000, undefined, 0).crossings.length).toBe(0);
  const epochRes = graph.observePose({ x: 1.30, y: 0 }, 4_100, undefined, 1);
  expect(epochRes.crossings.length).toBe(0);
  expect(epochRes.ambiguous.length).toBe(1);
  expect(epochRes.ambiguous[0]!.reason).toBe('epoch-change');
  expect(graph.epoch).toBe(1);
  expect(graph.passages.getPassages().length).toBe(0);
  expect(graph.planZoneRoute(0, zoneB, { nowMs: 4_200 })).toEqual([]);
  expect(graph.allZones.length).toBe(1);
  expect(graph.allZones[0]!.epoch).toBe(1);
});
