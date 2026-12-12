import { expect, test } from 'bun:test';
import {
  makeApproachCooldownKey,
  RecoveryLadder,
  RECOVERY_LADDER_PARAMS,
  type MotionTelemetrySample,
} from './RecoveryLadder';

function makeSample(overrides: Partial<MotionTelemetrySample> = {}): MotionTelemetrySample {
  return {
    time: 0,
    pose: { x: 0, y: 0, theta: 0 },
    commandedSpeedMps: 0.25,
    isIntentionalTurn: false,
    isPaused: false,
    isInspecting: false,
    isManualReturn: false,
    recentContacts: [],
    recentTargets: [],
    localizationConfidence: 0.9,
    telemetryAgeMs: 50,
    remainingBudgetReserveS: 60,
    ...overrides,
  };
}

test('Intentional turn, pause, braking, and stopped inspection never trigger slip/stall escalation', () => {
  const scenarios: Array<{
    name: string;
    makeTick: (tMs: number, stepIdx: number) => Partial<MotionTelemetrySample>;
  }> = [
    {
      name: 'intentionalTurn',
      makeTick: (_t, i) => ({
        pose: { x: 0, y: 0, theta: (i * 0.25) % (2 * Math.PI) },
        commandedSpeedMps: 0,
        isIntentionalTurn: true,
      }),
    },
    {
      name: 'paused',
      makeTick: () => ({
        pose: { x: 0, y: 0, theta: 0 },
        commandedSpeedMps: 0.25,
        isPaused: true,
      }),
    },
    {
      name: 'inspecting',
      makeTick: () => ({
        pose: { x: 0, y: 0, theta: 0 },
        commandedSpeedMps: 0,
        isInspecting: true,
      }),
    },
    {
      name: 'braking',
      makeTick: () => ({
        pose: { x: 0, y: 0, theta: 0 },
        commandedSpeedMps: 0.04,
        isBraking: true,
      }),
    },
  ];

  for (const scenario of scenarios) {
    const ladder = new RecoveryLadder();
    for (let i = 0; i <= 80; i++) {
      const tMs = i * 100; // 8 seconds (> 5 s historical stall threshold)
      const directive = ladder.step(makeSample({ time: tMs, ...scenario.makeTick(tMs, i) }));
      expect(directive.issue).toBe('none');
      expect(directive.level).toBe(0);
      expect(directive.action).toBe('continue');
    }
    // Historical 5s/<12cm stall metric records the stationary wait, while command-conditioned stays 0.
    expect(ladder.stats.historicalStallMs).toBeGreaterThan(0);
    expect(ladder.stats.commandConditionedStallMs).toBe(0);
    expect(ladder.stats.totalEpisodes).toBe(0);
  }

  // Contrast: commanded forward motion with negligible translation DOES trigger slip and escalates.
  const slipLadder = new RecoveryLadder();
  let triggeredAt = -1;
  for (let i = 0; i <= 60; i++) {
    const tMs = i * 100;
    const d = slipLadder.step(makeSample({ time: tMs, commandedSpeedMps: 0.25, pose: { x: 0.01, y: 0, theta: 0 } }));
    if (d.issue === 'slip') {
      triggeredAt = tMs;
      expect(d.level).toBe(1);
      expect(d.action).toBe('replanLocal');
      break;
    }
  }
  expect(triggeredAt).toBe(RECOVERY_LADDER_PARAMS.slipWindowMs);
  expect(slipLadder.stats.commandConditionedStallMs).toBeGreaterThan(0);
});

test('Escalation keys cooldowns by (target, approachSide), detects A->B->A oscillation, and verifies recovery outcomes', () => {
  const ladder = new RecoveryLadder();
  const oscillatingTargets = [
    { targetKey: 'door-north', approachSide: 'left', tMs: 1_000 },
    { targetKey: 'frontier-east', approachSide: 'left', tMs: 2_000 },
    { targetKey: 'door-north', approachSide: 'left', tMs: 3_000 },
  ];

  // Level 1: detect A->B->A oscillation without net progress.
  const l1 = ladder.step(makeSample({
    time: 3_000,
    pose: { x: 0, y: 0, theta: 0 },
    recentTargets: oscillatingTargets,
  }));
  expect(l1.issue).toBe('oscillation');
  expect(l1.level).toBe(1);
  expect(l1.action).toBe('replanLocal');

  // Level 2 after escalation interval: records failure for (door-north, left), does not yet cooldown.
  const l2 = ladder.step(makeSample({
    time: 6_000,
    pose: { x: 0.02, y: 0, theta: 0 },
    recentTargets: oscillatingTargets,
  }));
  expect(l2.issue).toBe('oscillation');
  expect(l2.level).toBe(2);
  expect(l2.action).toBe('retreatAndShiftApproach');
  expect(l2.enteredNewLevel).toBe(true);
  const held = ladder.step(makeSample({
    time: 6_100,
    pose: { x: 0.02, y: 0, theta: 0 },
    recentTargets: oscillatingTargets,
  }));
  expect(held.level).toBe(2);
  expect(held.enteredNewLevel).toBe(false);
  expect(l2.cooldownKey).toBe(makeApproachCooldownKey('door-north', 'left'));
  expect(ladder.getApproachFailureCount('door-north', 'left')).toBe(1);
  expect(ladder.getApproachFailureCount('door-north', 'right')).toBe(0);

  // Level 3 after another interval: applies local cooldown ONLY to (door-north, left), NOT opposite side.
  const l3 = ladder.step(makeSample({
    time: 9_000,
    pose: { x: 0.03, y: 0, theta: 0 },
    recentTargets: oscillatingTargets,
  }));
  expect(l3.issue).toBe('oscillation');
  expect(l3.level).toBe(3);
  expect(l3.action).toBe('cooldownAndSwitch');
  expect(l3.cooldownKey).toBe('door-north::left');
  expect(ladder.isApproachOnCooldown('door-north', 'left', 9_100)).toBe(true);
  expect(ladder.isApproachOnCooldown('door-north', 'right', 9_100)).toBe(false);

  // Switching to a new target and making >= 30 cm progress within 15 s enters 10 s observation -> succeeded.
  const switched = ladder.step(makeSample({
    time: 12_000,
    pose: { x: 0.40, y: 0, theta: 0 },
    currentTargetKey: 'door-north',
    approachSide: 'right',
    recentTargets: [{ targetKey: 'door-south', approachSide: 'right', tMs: 12_000 }],
  }));
  expect(switched.issue).toBe('none');
  expect(switched.level).toBe(0);
  expect(ladder.activeOutcome?.status).toBe('observing');

  // Survive 10 s relapse observation window without new issues -> verified succeeded.
  ladder.step(makeSample({
    time: 22_000,
    pose: { x: 0.90, y: 0, theta: 0 },
    currentTargetKey: 'door-south',
    approachSide: 'right',
  }));
  expect(ladder.stats.succeeded).toBe(1);
  expect(ladder.stats.relapsed).toBe(0);
  expect(ladder.activeOutcome).toBeUndefined();

  // Bounded failure memory & reset invariant.
  for (let k = 0; k < RECOVERY_LADDER_PARAMS.maxApproachFailures + 10; k++) {
    ladder.recordApproachFailure(`target-${k}`, 'left', 25_000 + k, true);
  }
  expect(ladder.getFailedApproaches().length).toBeLessThanOrEqual(RECOVERY_LADDER_PARAMS.maxApproachFailures);

  ladder.reset();
  expect(ladder.getFailedApproaches().length).toBe(0);
  expect(ladder.outcomes.length).toBe(0);
  expect(ladder.stats.totalEpisodes).toBe(0);
});

test('Active return order is strictly preserved across all recovery levels, and stale telemetry defers safely', () => {
  const ladder = new RecoveryLadder();

  // Stale telemetry during active return defers safely without blind maneuvers or ladder escalation.
  const stale = ladder.step(makeSample({
    time: 1_000,
    isManualReturn: true,
    telemetryAgeMs: RECOVERY_LADDER_PARAMS.staleTelemetryMs + 200,
  }));
  expect(stale.issue).toBe('staleTelemetry');
  expect(stale.level).toBe(0);
  expect(stale.action).toBe('haltSafe');
  expect(stale.preserveReturnOrder).toBe(true);
  expect(ladder.stats.totalEpisodes).toBe(0);

  // Fresh telemetry resumes: trigger slip and escalate through Levels 1 -> 2 -> 3 -> 4 under manual return.
  const seenLevels = new Set<number>();
  const seenActions: string[] = [];
  for (let t = 2_000; t <= 17_000; t += 1_000) {
    const d = ladder.step(makeSample({
      time: t,
      pose: { x: 0, y: 0, theta: 0 },
      commandedSpeedMps: 0.25,
      isManualReturn: true,
      currentTargetKey: 'return-door',
      approachSide: 'left',
      localizationConfidence: 0.30, // even with degraded confidence, return order must stay preserved
    }));
    expect(d.preserveReturnOrder).toBe(true);
    if (d.level > 0 && !seenLevels.has(d.level)) {
      seenLevels.add(d.level);
      seenActions.push(d.action);
    }
  }
  expect(Array.from(seenLevels)).toEqual([1, 2, 3, 4]);
  expect(seenActions).toEqual([
    'replanLocal',
    'retreatAndShiftApproach',
    'cooldownAndSwitch',
    'returnHome',
  ]);

  // Level 4 during active return with no defensible route halts safely while still preserving return order.
  const halted = ladder.step(makeSample({
    time: 18_000,
    pose: { x: 0, y: 0, theta: 0 },
    commandedSpeedMps: 0.25,
    isManualReturn: true,
    hasDefensibleRoute: false,
  }));
  expect(halted.level).toBe(4);
  expect(halted.action).toBe('haltSafe');
  expect(halted.preserveReturnOrder).toBe(true);
});

test('Classifies boxedIn, orbiting, uncertainLocalization, transientObstacle, and Level 4 outcomes', () => {
  // 1. Boxed in (3 distinct nearby contact directions -> Level 2 retreat & shift)
  const boxed = new RecoveryLadder();
  const dBoxed = boxed.step(makeSample({
    time: 5_000,
    pose: { x: 0, y: 0, theta: 0 },
    recentContacts: [
      { x: 0.15, y: 0, impactDirRad: 0, tMs: 4_000 },
      { x: 0, y: 0.15, impactDirRad: Math.PI / 2, tMs: 4_500 },
      { x: -0.15, y: 0, impactDirRad: Math.PI, tMs: 4_800 },
    ],
  }));
  expect(dBoxed.issue).toBe('boxedIn');
  expect(dBoxed.level).toBe(2);
  expect(dBoxed.action).toBe('retreatAndShiftApproach');

  // 2. Orbiting (high revisit density + accumulated turn without new explored area -> Level 3 switch)
  const orbit = new RecoveryLadder();
  let lastOrbit = orbit.step(makeSample({ time: 0, exploredAreaM2: 2.0 }));
  for (let i = 1; i <= 60; i++) {
    const phi = (i / 60) * 3 * Math.PI;
    const r = 0.22;
    lastOrbit = orbit.step(makeSample({
      time: i * 200,
      pose: { x: r * Math.cos(phi), y: r * Math.sin(phi), theta: phi + Math.PI / 2 },
      commandedSpeedMps: 0.22,
      exploredAreaM2: 2.0,
      currentTargetKey: 'sector-A',
      approachSide: 'left',
    }));
  }
  expect(lastOrbit.issue).toBe('orbiting');
  expect(lastOrbit.level).toBe(3);
  expect(lastOrbit.action).toBe('cooldownAndSwitch');

  // 3. Uncertain localization (free-space contradiction + low confidence -> Level 4 seekReference)
  const loc = new RecoveryLadder();
  const dLoc = loc.step(makeSample({
    time: 4_000,
    localizationConfidence: 0.30,
    recentContacts: [
      { x: 0.2, y: 0, impactDirRad: 0, tMs: 3_800, inPreviouslyFreeSpace: true, consistent: false },
    ],
  }));
  expect(dLoc.issue).toBe('uncertainLocalization');
  expect(dLoc.level).toBe(4);
  expect(dLoc.action).toBe('seekReference');

  // Budget exhausted at Level 4 -> returnHome (with preserveReturnOrder: true)
  const dBudget = loc.step(makeSample({
    time: 4_500,
    localizationConfidence: 0.30,
    remainingBudgetReserveS: 0,
    recentContacts: [
      { x: 0.2, y: 0, impactDirRad: 0, tMs: 4_400, inPreviouslyFreeSpace: true, consistent: false },
    ],
  }));
  expect(dBudget.level).toBe(4);
  expect(dBudget.action).toBe('returnHome');
  expect(dBudget.preserveReturnOrder).toBe(true);

  // 4. Transient obstacle (obstruction on verified free leg with healthy confidence -> Level 1 replanLocal)
  const trans = new RecoveryLadder();
  const dTrans = trans.step(makeSample({
    time: 4_000,
    localizationConfidence: 0.85,
    recentContacts: [
      { x: 0.2, y: 0, impactDirRad: 0, tMs: 3_900, onVerifiedFreeLeg: true },
    ],
  }));
  expect(dTrans.issue).toBe('transientObstacle');
  expect(dTrans.level).toBe(1);
  expect(dTrans.action).toBe('replanLocal');

  // Early mission end before 10 s relapse observation completes -> truncated (separate from succeeded/relapsed)
  trans.step(makeSample({ time: 5_000, pose: { x: 0.4, y: 0, theta: 0 }, recentContacts: [] }));
  expect(trans.activeOutcome?.status).toBe('observing');
  trans.finalizeMission(8_000);
  expect(trans.stats.truncated).toBe(1);
  expect(trans.stats.succeeded).toBe(0);
});
