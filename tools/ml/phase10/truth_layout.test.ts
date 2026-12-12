import { describe, expect, test } from 'bun:test';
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
import { CAUSAL_FAILURE_CODES, evaluateDoorObjects, mission } from './mission';

describe('Phase 12C TruthLayout & M0/12B offline evaluation invariants', () => {
  test('polygon truth marks {1, 5} on direct room 1 -> 5 transit and never infers rooms 2, 3, 4', () => {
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
      ],
      homeZone: 1,
      familyId: 'non-sequential',
      canonicalSignature: 'non-sequential:0001',
      rotationDeg: 0,
      reflected: false,
    };

    expect(segmentIntersectsPortal([1.5, 1.0], [2.5, 1.0], layout.portals[0]!)).toBe(true);
    expect(segmentIntersectsPortal([1.5, 0.2], [2.5, 0.2], layout.portals[0]!)).toBe(false);

    const traj = [
      { x: 0.4, y: 0.4, t: 0 },
      { x: 1.5, y: 1.5, t: 500 },
      { x: 1.9, y: 1.0, t: 900 },
      { x: 2.3, y: 1.0, t: 1200 },
      { x: 3.4, y: 0.5, t: 2000 },
      { x: 3.4, y: 1.5, t: 2800 },
      { x: 2.6, y: 1.5, t: 3500 },
    ];
    const evalRes = evaluateTruthZoneVisits(traj, layout);
    expect([...evalRes.visitedZones].sort((a, b) => a - b)).toEqual([1, 5]);
    expect(evalRes.visitedZones.has(2)).toBe(false);
    expect(evalRes.visitedZones.has(3)).toBe(false);
    expect(evalRes.visitedZones.has(4)).toBe(false);
    expect(evalRes.perZone.find(z => z.id === 5)?.usefulWork).toBe(true);

    // Threshold poke without real interior progress fails usefulWork
    const poke = evaluateTruthZoneVisits([
      { x: 0.5, y: 1.0, t: 0 },
      { x: 1.9, y: 1.0, t: 400 },
      { x: 2.1, y: 1.0, t: 700 },
      { x: 1.8, y: 1.0, t: 1000 },
    ], layout);
    expect(poke.perZone.find(z => z.id === 5)?.usefulWork).toBe(false);
  });

  test('all 8 Phase 12C scenario families generate valid connected rooms and rotation-invariant canonical signatures', () => {
    const seeds = deriveScenarioSeeds(42);
    expect(new Set([seeds.geometrySeed, seeds.dynamicsSeed, seeds.faultSeed, seeds.policySeed]).size).toBe(4);

    for (let i = 0; i < PHASE12C_FAMILIES.length; i++) {
      const stage = PHASE12C_STAGE_OFFSET + i;
      const base = scenario({ seed: 3, stage, split: 'val', rotationDeg: 0, reflected: false });
      expect(base.truthLayout.familyId).toBe(PHASE12C_FAMILIES[i]!);

      for (const rot of [0, 90, 180] as readonly RotationDeg[]) {
        const s = scenario({ seed: 3, stage, split: 'val', rotationDeg: rot, reflected: rot === 180 });
        expect(s.truthLayout.canonicalSignature).toBe(base.truthLayout.canonicalSignature);
        const mapRoom = roomInMapFrame(s.room);
        const geom = new RoomGeometry(mapRoom);
        expect(pointInPolygon([0, 0], mapRoom.bounds)).toBe(true);
        expect(geom.surface(0, 0, 0.12)).toBeNull();
        for (const p of s.truthLayout.portals) {
          const mx = (p.endpoints[0][0] + p.endpoints[1][0]) / 2;
          const my = (p.endpoints[0][1] + p.endpoints[1][1]) / 2;
          expect(geom.surface(mx, my, 0.08)).toBeNull();
        }
      }
    }
  });

  test('object-level doorway matching enforces 1-to-1 assignment and counts duplicates as FP', () => {
    const truthPortals: TruthPortal[] = [
      { id: 1, from: 1, to: 2, endpoints: [[2.0, -0.3], [2.0, 0.3]] },
      { id: 2, from: 2, to: 3, endpoints: [[5.0, 0.5], [5.0, 1.1]] },
    ];
    const preds: Point[] = [[2.01, 0.02], [1.96, -0.04], [2.08, 0.05], [0.0, 3.0]];
    const res = evaluateDoorObjects(preds, truthPortals, { maxCenterDistanceM: 0.45 });
    expect(res.tp).toBe(1);
    expect(res.duplicates).toBe(2);
    expect(res.fp).toBe(3);
    expect(res.fn).toBe(1);
    expect(res.precision).toBeCloseTo(0.25, 6);
    expect(res.recall).toBeCloseTo(0.5, 6);
    expect(res.falseDoorsPerMission).toBe(3);
  });

  test('failure taxonomy, DecisionTrace, and doorway funnel run cleanly for heuristic-legacy vs heuristic', () => {
    for (const useUnifiedHomePlan of [false, true]) {
      const res = mission(
        { stage: 7, seed: 0, split: 'val' },
        { useUnifiedHomePlan, maxDurationMs: 45_000, coverageSnapshots: true },
      );
      expect(res.diagnostics).toBeDefined();
      expect(CAUSAL_FAILURE_CODES.includes(res.diagnostics!.primaryFailureCode)).toBe(true);
      expect(res.diagnostics!.doorwayFunnel.totalPortals).toBe(1);
      expect(res.diagnostics!.traceSummary.count).toBeGreaterThan(0);
    }
  });
});
