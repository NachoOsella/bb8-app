// Standalone Phase 12C + M0/12B offline evaluation verification script.
// Run with: bun tools/ml/phase10/check_phase12c.ts
import { strict as assert } from 'node:assert';
import { RoomGeometry, roomInMapFrame } from '../../../app/src/sim/geometry';
import {
  PHASE12C_FAMILIES,
  PHASE12C_STAGE_OFFSET,
  deriveScenarioSeeds,
  evaluateTruthZoneVisits,
  pointInPolygon,
  scenario,
  segmentIntersectsPortal,
  type Point,
  type RotationDeg,
  type TruthLayout,
  type TruthPortal,
} from './scenarios';
import {
  CAUSAL_FAILURE_CODES,
  evaluateDoorObjects,
  mission,
} from './mission';

/** Flood-fill physical reachability check at 0.05 m resolution with 0.08 m clearance radius. */
function verifyPhysicalConnectivity(
  label: string,
  room: ReturnType<typeof scenario>['room'],
  truthLayout: TruthLayout,
): void {
  const mapRoom = roomInMapFrame(room);
  const geom = new RoomGeometry(mapRoom);
  // Home (0, 0) must be strictly inside bounds and clear of obstacles
  assert.ok(pointInPolygon([0, 0], mapRoom.bounds), `${label}: home outside bounds`);
  assert.equal(geom.surface(0, 0, 0.12), null, `${label}: home lacks clearance`);

  const homeRoom = truthLayout.rooms.find(r => r.id === truthLayout.homeZone);
  assert.ok(homeRoom, `${label}: missing homeZone ${truthLayout.homeZone}`);
  assert.ok(pointInPolygon([0, 0], homeRoom.polygon), `${label}: home not inside homeZone polygon`);

  const res = 0.05;
  const xs = mapRoom.bounds.map(p => p[0]);
  const ys = mapRoom.bounds.map(p => p[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const width = Math.ceil((Math.max(...xs) - minX) / res);
  const height = Math.ceil((Math.max(...ys) - minY) / res);
  const open = new Uint8Array(width * height);
  for (let j = 0; j < height; j++) {
    const y = minY + (j + 0.5) * res;
    for (let i = 0; i < width; i++) {
      const x = minX + (i + 0.5) * res;
      if (pointInPolygon([x, y], mapRoom.bounds) && !geom.surface(x, y, 0.08)) {
        open[j * width + i] = 1;
      }
    }
  }

  const startI = Math.floor((0 - minX) / res);
  const startJ = Math.floor((0 - minY) / res);
  const startIdx = startJ * width + startI;
  assert.equal(open[startIdx], 1, `${label}: start cell not open`);

  const seen = new Uint8Array(open.length);
  const stack = [startIdx];
  seen[startIdx] = 1;
  while (stack.length > 0) {
    const idx = stack.pop()!;
    const i = idx % width;
    const j = (idx - i) / width;
    const visit = (next: number) => {
      if (open[next] && !seen[next]) {
        seen[next] = 1;
        stack.push(next);
      }
    };
    if (i > 0) visit(idx - 1);
    if (i + 1 < width) visit(idx + 1);
    if (j > 0) visit(idx - width);
    if (j + 1 < height) visit(idx + width);
  }

  // Every truth room must have substantial physically reachable floor area from home
  for (const r of truthLayout.rooms) {
    let reachableInRoom = 0;
    for (let j = 0; j < height; j++) {
      const y = minY + (j + 0.5) * res;
      for (let i = 0; i < width; i++) {
        if (!seen[j * width + i]) continue;
        const x = minX + (i + 0.5) * res;
        if (pointInPolygon([x, y], r.polygon)) reachableInRoom++;
      }
    }
    assert.ok(reachableInRoom >= 40, `${label}: room ${r.id} has only ${reachableInRoom} reachable cells`);
  }

  // Every portal midpoint must lie in physically open space and connect valid rooms
  const roomIds = new Set(truthLayout.rooms.map(r => r.id));
  for (const p of truthLayout.portals) {
    assert.ok(roomIds.has(p.from) && roomIds.has(p.to), `${label}: portal ${p.id} references unknown room`);
    const mx = (p.endpoints[0][0] + p.endpoints[1][0]) / 2;
    const my = (p.endpoints[0][1] + p.endpoints[1][1]) / 2;
    const widthM = Math.hypot(p.endpoints[1][0] - p.endpoints[0][0], p.endpoints[1][1] - p.endpoints[0][1]);
    assert.ok(widthM >= 0.35, `${label}: portal ${p.id} too narrow (${widthM.toFixed(3)} m)`);
    assert.equal(geom.surface(mx, my, 0.08), null, `${label}: portal ${p.id} midpoint obstructed`);
  }
}

// ---------------------------------------------------------------------------
// (a) Polygon truth: room 1 -> room 5 directly marks {1, 5}, NEVER {2, 3, 4}
// ---------------------------------------------------------------------------
{
  const layout: TruthLayout = {
    rooms: [
      { id: 1, polygon: [[0, 0], [2, 0], [2, 2], [0, 2]] },
      { id: 2, polygon: [[0, 2], [2, 2], [2, 4], [0, 4]] },
      { id: 3, polygon: [[2, 2], [4, 2], [4, 4], [2, 4]] },
      { id: 4, polygon: [[0, -2], [2, -2], [2, 0], [0, 0]] },
      { id: 5, polygon: [[2, 0], [4, 0], [4, 2], [2, 2]] },
    ],
    portals: [
      { id: 1, from: 1, to: 5, endpoints: [[2, 0.7], [2, 1.3]] },
      { id: 2, from: 1, to: 2, endpoints: [[0.7, 2], [1.3, 2]] },
      { id: 3, from: 2, to: 3, endpoints: [[2, 2.7], [2, 3.3]] },
      { id: 4, from: 1, to: 4, endpoints: [[0.7, 0], [1.3, 0]] },
    ],
    homeZone: 1,
    familyId: 'synthetic-non-sequential',
    canonicalSignature: 'synthetic:1to5',
    rotationDeg: 0,
    reflected: false,
  };

  assert.equal(pointInPolygon([1, 1], layout.rooms[0]!.polygon), true);
  assert.equal(pointInPolygon([3, 1], layout.rooms[0]!.polygon), false);
  assert.equal(segmentIntersectsPortal([1.5, 1.0], [2.5, 1.0], layout.portals[0]!), true);
  assert.equal(segmentIntersectsPortal([1.5, 0.2], [2.5, 0.2], layout.portals[0]!), false);

  // Move from room 1 straight through portal 1 into room 5 and sweep 2+ sectors in both rooms
  const traj = [
    { x: 0.4, y: 0.4, t: 0 },
    { x: 1.5, y: 1.5, t: 500 },
    { x: 1.9, y: 1.0, t: 1000 },
    { x: 2.3, y: 1.0, t: 1300 },
    { x: 2.5, y: 0.5, t: 1800 },
    { x: 3.4, y: 0.6, t: 2500 },
    { x: 3.4, y: 1.5, t: 3200 },
    { x: 2.6, y: 1.5, t: 3900 },
  ];
  const res = evaluateTruthZoneVisits(traj, layout);
  assert.deepEqual([...res.visitedZones].sort((a, b) => a - b), [1, 5]);
  assert.equal(res.visitedZones.has(2), false);
  assert.equal(res.visitedZones.has(3), false);
  assert.equal(res.visitedZones.has(4), false);
  assert.equal(res.crossedPortals.has(1), true);
  assert.equal(res.allZonesVisited, false);
  const z5 = res.perZone.find(z => z.id === 5)!;
  assert.ok(z5.distinctSectors >= 2, `Expected >=2 sectors in room 5, got ${z5.distinctSectors}`);
  assert.ok(z5.visitedInteriorFraction >= 0.12, `Expected interior progress in room 5, got ${z5.visitedInteriorFraction}`);
  assert.equal(z5.usefulWork, true);

  // Brief threshold poke (10 cm into room 5 and back out) must NOT qualify as useful work
  const pokeTraj = [
    { x: 0.5, y: 1.0, t: 0 },
    { x: 1.9, y: 1.0, t: 500 },
    { x: 2.1, y: 1.0, t: 800 },
    { x: 1.8, y: 1.0, t: 1100 },
  ];
  const pokeRes = evaluateTruthZoneVisits(pokeTraj, layout);
  assert.equal(pokeRes.perZone.find(z => z.id === 5)!.usefulWork, false);
  console.log('[PASS] (a) Polygon truth: room 1 -> 5 marks {1, 5} only; usefulWork distinguishes sweep vs poke');
}

// ---------------------------------------------------------------------------
// (b) All 8 Phase 12C families + coherent 0/90/180/270 rotations & reflections
// ---------------------------------------------------------------------------
{
  const seeds = deriveScenarioSeeds(12345);
  assert.equal(new Set([seeds.geometrySeed, seeds.dynamicsSeed, seeds.faultSeed, seeds.policySeed]).size, 4);

  for (let idx = 0; idx < PHASE12C_FAMILIES.length; idx++) {
    const family = PHASE12C_FAMILIES[idx]!;
    const stage = PHASE12C_STAGE_OFFSET + idx;
    const base = scenario({ seed: 7, stage, split: 'val', rotationDeg: 0, reflected: false });
    assert.equal(base.truthLayout.familyId, family);
    verifyPhysicalConnectivity(`${family}@0`, base.room, base.truthLayout);

    for (const rot of [90, 180, 270] as readonly RotationDeg[]) {
      const rotated = scenario({ seed: 7, stage, split: 'val', rotationDeg: rot, reflected: rot === 180 });
      assert.equal(rotated.truthLayout.canonicalSignature, base.truthLayout.canonicalSignature,
        `${family}: canonicalSignature changed under rotation ${rot}`);
      assert.equal(rotated.truthLayout.rooms.length, base.truthLayout.rooms.length);
      assert.equal(rotated.truthLayout.portals.length, base.truthLayout.portals.length);
      verifyPhysicalConnectivity(`${family}@${rot}`, rotated.room, rotated.truthLayout);
    }

    // Separated dynamics seed preserves identical geometry
    const altDyn = scenario({ seed: 7, stage, split: 'val', rotationDeg: 0, reflected: false, dynamicsSeed: 999_999 });
    assert.deepEqual(altDyn.room.bounds, base.room.bounds);
    assert.equal(altDyn.truthLayout.canonicalSignature, base.truthLayout.canonicalSignature);
  }
  console.log(`[PASS] (b) All ${PHASE12C_FAMILIES.length} Phase 12C families + 90/180/270 rotations physically connected & signature-invariant`);
}

// ---------------------------------------------------------------------------
// (c) Object-level 1-to-1 doorway matching counts duplicates as FP
// ---------------------------------------------------------------------------
{
  const truthPortals: TruthPortal[] = [
    { id: 1, from: 1, to: 2, endpoints: [[2.0, -0.3], [2.0, 0.3]] },
    { id: 2, from: 2, to: 3, endpoints: [[5.0, 0.5], [5.0, 1.1]] },
  ];
  // 3 predictions clustered on Portal 1, 0 predictions near Portal 2, 1 spurious false door far away
  const preds: Point[] = [
    [2.02, 0.01],
    [1.95, 0.08],
    [2.10, -0.05],
    [0.0, 3.0],
  ];
  const evalObj = evaluateDoorObjects(preds, truthPortals, { maxCenterDistanceM: 0.45 });
  assert.equal(evalObj.tp, 1);
  assert.equal(evalObj.duplicates, 2);
  assert.equal(evalObj.fp, 3); // 2 duplicates on portal 1 + 1 far false door
  assert.equal(evalObj.fn, 1); // portal 2 missed
  assert.ok(Math.abs(evalObj.precision! - 0.25) < 1e-9);
  assert.ok(Math.abs(evalObj.recall! - 0.5) < 1e-9);
  assert.equal(evalObj.falseDoorsPerMission, 3);
  console.log('[PASS] (c) Object-level doorway matching: 1-to-1 TP=1, duplicates=2, FP=3, FN=1');
}

// ---------------------------------------------------------------------------
// (d) Failure taxonomy, doorway funnel & heuristic-legacy vs heuristic on connected missions
// ---------------------------------------------------------------------------
{
  const diagSeeds = [0, 1];
  const diagRows: Array<{
    seed: number;
    variant: string;
    coverage: number;
    actualHome: number;
    zonesAndHome: number;
    usefulZonesAndHome: number;
    primaryFailure: string;
    funnelCrossed: string;
    rawEtaMaxS: number | null;
  }> = [];

  for (const seed of diagSeeds) {
    for (const variant of ['heuristic-legacy', 'heuristic'] as const) {
      const res = mission(
        { stage: 7, seed, split: 'val' },
        { useUnifiedHomePlan: variant === 'heuristic', maxDurationMs: 60_000, coverageSnapshots: true },
      );
      assert.ok(res.diagnostics, `Missing diagnostics for ${variant}`);
      assert.ok(CAUSAL_FAILURE_CODES.includes(res.diagnostics.primaryFailureCode));
      assert.equal(res.diagnostics.doorwayFunnel.totalPortals, 1);
      assert.ok(res.diagnostics.traceSummary.count > 0, `No DecisionTrace captured for ${variant}`);
      diagRows.push({
        seed,
        variant,
        coverage: Number(res.metrics.coverage!.toFixed(3)),
        actualHome: res.metrics.actualHome!,
        zonesAndHome: res.metrics.zonesAndHome!,
        usefulZonesAndHome: res.metrics.usefulZonesAndHome!,
        primaryFailure: res.diagnostics.primaryFailureCode,
        funnelCrossed: `${res.diagnostics.doorwayFunnel.crossed}/${res.diagnostics.doorwayFunnel.totalPortals}`,
        rawEtaMaxS: res.diagnostics.rawHomeEtaS.maxS === null ? null : Number(res.diagnostics.rawHomeEtaS.maxS.toFixed(1)),
      });
    }
  }
  console.log('[PASS] (d) Failure taxonomy, DecisionTrace & doorway funnel verified (heuristic-legacy vs heuristic):');
  console.table(diagRows);
}
