// Classic Explore episode with the live BaselineMapper (ADR-028): the same loop as tools/sim/session.ts
// (Simulator + SimAutonomy, 100 ms brain ticks), without recording session lines.
import type { BehaviorCommand } from '../../../app/src/brain/behaviors/types';
import { BaselineMapper } from '../../../app/src/brain/map/BaselineMapper';
import { Simulator } from '../../../app/src/sim/Simulator';
import type { Room, SimNoiseParams, SimPose, TruthData, TruthGrid } from '../../../app/src/sim/types';
import { SimAutonomy } from '../../sim/autonomy';

const TICK_MS = 100;
const BATTERY_OK = 2; // doc 04 §4.1
const MAX_SPEED = 255;

/** Called after the brain tick at tMs, before that tick's command is applied. truePose is the simulator pose. */
export type EpisodeSnapshot = (tMs: number, mapper: BaselineMapper, truePose: Readonly<SimPose>, truth: TruthGrid) => void;

export type EpisodeResult = { mapper: BaselineMapper; truth: TruthData; endMs: number };

/**
 * Runs classic Explore until durationMs or until Explore hands control back (mode manual).
 * onSnapshot fires at every tick with t ≥ the next snapshot time, starting at firstSnapshotMs
 * (default snapshotEveryMs), then every snapshotEveryMs.
 */
export function exploreEpisode(
  room: Room, episodeSeed: number, durationMs: number, noise?: Partial<SimNoiseParams>,
  onSnapshot?: EpisodeSnapshot, snapshotEveryMs = 50_000, firstSnapshotMs = snapshotEveryMs,
): EpisodeResult {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new RangeError('Episode duration must be a positive integer (ms)');
  const simulator = new Simulator(room, episodeSeed, noise);
  const mapper = new BaselineMapper();
  const autonomy = new SimAutonomy({ behavior: 'explore' }, MAX_SPEED, BATTERY_OK, mapper);
  const truthGrid = simulator.truth().grid;
  autonomy.observe({ t: 0, kind: 'sample', sample: simulator.sample() });
  let nextSnapshot = firstSnapshotMs;

  for (let t = 0; ; t = simulator.nowMs) {
    // Mirrors simulateSession: a tail shorter than one tick ends without a new command.
    if (t >= durationMs && t % TICK_MS !== 0) break;
    const { command } = autonomy.step(t);
    if (onSnapshot && t >= nextSnapshot && autonomy.name !== 'manual') {
      const { x, y, theta } = simulator.truth().trajectory.at(-1)!;
      onSnapshot(t, mapper, { x, y, theta }, truthGrid);
      while (nextSnapshot <= t) nextSnapshot += snapshotEveryMs;
    }
    if (t >= durationMs || autonomy.name === 'manual') break;
    apply(simulator, command);
    for (const event of simulator.step(Math.min(TICK_MS, durationMs - t))) autonomy.observe(event);
  }
  return { mapper, truth: simulator.truth(), endMs: simulator.nowMs };
}

function apply(simulator: Simulator, command: BehaviorCommand): void {
  if (command.kind === 'none') return;
  const heading = 'headingDeg' in command ? Math.round(command.headingDeg) % 360 : 0;
  simulator.roll(command.kind === 'roll' ? command.speed : 0, heading, command.kind !== 'stop');
}
