import { expect, test } from 'bun:test';
import { PHASE10_CUE_KINDS } from '../shared/phase10';
import { AutonomyCueGate, CUE_GATE_PARAMS, type CueContext } from './autonomyCues';

// Doc 10 §13B: emotion must match what really happened and never spam. Physical safety: no gesture
// moves BB-8 unless it is stopped and the arrival is evidence-supported.
test('13B cue gate: no celebration without evidence, silent while manual/recovering, rate limit holds', () => {
  const calm: CueContext = { manual: false, recovering: false, speedMps: 0, batteryGuard: false, arrivalEvidence: false };

  // An "evidence" cue without the brain's evidence flag never celebrates or gestures.
  const fake = new AutonomyCueGate().admit('arrivedHomeEvidence', 0, 0, calm);
  expect(fake?.event.kind).toBe('phase10HomeEstimated');
  expect(fake?.gesture).toBe(false);
  const real = new AutonomyCueGate().admit('arrivedHomeEvidence', 0, 0, { ...calm, arrivalEvidence: true });
  expect(real?.event.kind).toBe('phase10HomeEvidence');
  expect(real?.gesture).toBe(true);
  expect(new AutonomyCueGate().admit('arrivedHomeEvidence', 0, 0, { ...calm, arrivalEvidence: true, speedMps: 0.2 })?.gesture)
    .toBe(false);

  // Nothing at all while the user drives or a recovery maneuver runs, whatever the cue.
  const quiet = new AutonomyCueGate();
  for (const cue of PHASE10_CUE_KINDS) {
    expect(quiet.admit(cue, 0, 0, { ...calm, manual: true, arrivalEvidence: true })).toBeNull();
    expect(quiet.admit(cue, 0, 0, { ...calm, recovering: true, arrivalEvidence: true })).toBeNull();
  }

  // A burst of every cue every 100 ms for 3 minutes: non-priority reactions stay within the cap
  // in every window, and keep the global gap.
  const gate = new AutonomyCueGate();
  const shown: number[] = [];
  for (let t = 0; t < 180_000; t += 100) {
    for (const cue of PHASE10_CUE_KINDS) {
      const reaction = gate.admit(cue, t, t, calm);
      if (reaction && reaction.channel !== 'priority') shown.push(t);
    }
  }
  expect(shown.length).toBeGreaterThan(0);
  for (let i = 0; i < shown.length; i++) {
    if (i > 0) expect(shown[i]! - shown[i - 1]!).toBeGreaterThanOrEqual(CUE_GATE_PARAMS.globalGapMs);
    const inWindow = shown.filter(at => at > shown[i]! - CUE_GATE_PARAMS.windowMs && at <= shown[i]!).length;
    expect(inWindow).toBeLessThanOrEqual(CUE_GATE_PARAMS.maxPerWindow);
  }
  // Stale cues are dropped, not replayed late.
  expect(new AutonomyCueGate().admit('openingDiscovered', 0, CUE_GATE_PARAMS.maxAgeMs + 1, calm)).toBeNull();
});
