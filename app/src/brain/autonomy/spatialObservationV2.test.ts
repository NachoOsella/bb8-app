import { expect, test } from 'bun:test';
import { PHASE10_ACTIONS, PHASE10_CANDIDATE_SLOTS, PHASE10_CANDIDATE_V2_DIM, PHASE10_FEATURE_DIM } from '../../shared/phase10';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { buildPhase10Features } from './features';
import { SessionMemory } from './SessionMemory';
import { SPATIAL_V2_PACKED_LAYOUT, SpatialObservationV2Builder } from './spatialObservationV2';
import { StructureHypotheses } from './StructureHypotheses';
import type { Phase10Candidate } from './types';

function candidate(action: (typeof PHASE10_ACTIONS)[number], x: number, y: number, score: number): Phase10Candidate {
  return {
    action, actionIndex: PHASE10_ACTIONS.indexOf(action), target: { x, y },
    route: { ok: true, cells: [], waypoints: [{ x: x / 2, y: 0 }, { x, y }], cost: 30 },
    distanceM: Math.hypot(x, y), bearingRad: Math.atan2(y, x), expectedAreaM2: 1, infoGain: 0.4,
    uncertainty: 0.2, travelTimeS: 12, expectedContacts: 1, homeCostS: 9, attempts: 0, visits: 1,
    confidence: 0.8, novelty: 0.6, heuristicScore: score,
  };
}

// Training (bridge) and inference must see identical bytes, and slot k must describe candidate k.
test('v2 observation is deterministic and candidate rows follow slot order', () => {
  const grid = new ChunkedGrid();
  for (let j = -10; j <= 10; j++) grid.add(30, j, 2); // wall 1.5 m east
  for (let i = -5; i < 29; i++) grid.add(i, 0, -1); // free corridor
  const memory = new SessionMemory();
  for (let t = 0; t <= 20; t++) {
    memory.step({ pose: { x: 0.05 * t, y: 0, theta: 0 }, nowMs: 100 * t, grid, slamConfidence: 0.9, lost: false, collision: false });
  }
  const pose = { x: 1, y: 0, theta: 0.3 };
  const v1 = (cands: Phase10Candidate[]) => {
    const features = new Float32Array(PHASE10_FEATURE_DIM);
    buildPhase10Features(features, new Uint8Array(PHASE10_CANDIDATE_SLOTS), {
      pose, elapsedMs: 2000, traveledDistanceM: 1, returnEtaS: 10, reserveRatio: 0.8, confidence: 0.9,
      referenceAgeS: 1, contactConsistency: 1, loopRate: 0, coverageProgress: 0.1, pendingZones: 0,
      collisionAgeS: 5, turnDriftDeg: 1, batteryState: null,
    }, cands);
    return features;
  };
  const a = candidate('ExploreInterior', 1.2, 0.4, 0.9);
  const b = candidate('ReturnHome', 0, 0, 0.3);

  const pack = (cands: Phase10Candidate[]) => {
    const builder = new SpatialObservationV2Builder();
    const features = v1(cands);
    const mask = Uint8Array.from({ length: PHASE10_CANDIDATE_SLOTS }, (_, i) => (i < cands.length ? 1 : 0));
    builder.build({
      pose, nowMs: 2000, grid, memory, hypotheses: new StructureHypotheses(), v1Features: features, mask,
      candidates: cands, remainingS: 200, costMapRes: 0.05,
    });
    return builder.pack();
  };
  const ab = pack([a, b]);
  expect(Buffer.from(pack([a, b]).buffer).equals(Buffer.from(ab.buffer))).toBe(true);
  expect(ab.every(Number.isFinite)).toBe(true);
  expect(ab.subarray(0, 8192).some(v => v > 0)).toBe(true);

  const ba = pack([b, a]);
  const [c0] = SPATIAL_V2_PACKED_LAYOUT.candidates;
  const row = (p: Float32Array, k: number) => Array.from(p.subarray(c0 + k * PHASE10_CANDIDATE_V2_DIM, c0 + (k + 1) * PHASE10_CANDIDATE_V2_DIM));
  expect(row(ba, 0)).toEqual(row(ab, 1));
  expect(row(ba, 1)).toEqual(row(ab, 0));
  expect(row(ab, 2).every(v => v === 0)).toBe(true);
  expect(Array.from(ba.subarray(0, c0))).toEqual(Array.from(ab.subarray(0, c0)));
});
