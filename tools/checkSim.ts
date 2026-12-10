import { parseArgs } from 'node:util';
import type { SessionLine } from '../app/src/recorder/schema';
import { RoomGeometry } from '../app/src/sim/geometry';
import type { Room, TruthData } from '../app/src/sim/types';
import { WORLDS } from '../app/src/sim/worlds';
import { computeMetrics } from './replay/metrics';
import { replay, snapshotJson, type Mapper } from './replay/run';
import { checkAutonomy, checkAutonomySmoke } from './sim/checkAutonomy';
import { checkRooms } from './sim/checkRooms';
import { simulateSession } from './sim/session';

const SEEDS = [1, 2, 3, 4, 5];
const DURATION_MS = 60_000;
// Doc 07 §12: simulator portion of the Phase 5 exit criterion.
const EXIT_WORLDS = [WORLDS['box-center'], WORLDS['l-shape'], WORLDS.cluttered];
const EXIT_SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
const REQUIRED_ATE_REDUCTION_PERCENT = 25;

const { values } = parseArgs({
  args: Bun.argv.slice(2), options: { 'exit-check': { type: 'boolean' }, autonomy: { type: 'boolean' }, rooms: { type: 'boolean' } },
});
if ([values.autonomy, values['exit-check'], values.rooms].filter(Boolean).length > 1) {
  throw new Error('Choose one of --autonomy, --exit-check or --rooms');
}
const exitCheck = values['exit-check'] ?? false;
const seeds = exitCheck ? EXIT_SEEDS : SEEDS;
const worlds = exitCheck ? EXIT_WORLDS : Object.values(WORLDS);

type ReplayResult = ReturnType<typeof replay>;
type Score = {
  ate: number; meanAte: number | null; precision: number | null; recall: number | null; calibration: number | null; msPerTick: number;
};
type Comparison = { baseline: Score; slam: Score };
type SummaryScore = Score & { precision: number; recall: number };
type ComparisonSummary = { baseline: SummaryScore; slam: SummaryScore };

if (values.autonomy) checkAutonomy();
else if (values.rooms) checkRooms();
else checkPatrol();

function checkPatrol(): void {
  console.log(`Phase 5 ${exitCheck ? 'exit check' : 'simulator comparison'}: ${worlds.length} worlds × ${seeds.length} seeds, ${DURATION_MS / 1000} s per run.`);
  console.log(tableRow('world / statistic', 'base ATE (m)', 'slam ATE (m)', 'Δ ATE%', 'base prec/rec', 'slam prec/rec', 'SLAM cal', 'base/slam ms/tick'));
  const allScores: Comparison[] = [];
  for (const room of worlds) {
    if (new RoomGeometry(room).surface(room.home.x, room.home.y, 0.10)) {
      throw new Error(`${room.name}: insufficient clearance at home`);
    }
    const scores = seeds.map(seed => compare(room, seed));
    allScores.push(...scores);
    printComparison(`${room.name} mean`, summarize(scores, false));
    if (exitCheck) printComparison(`${room.name} worst`, summarize(scores, true));
  }

  const overall = exitCheck ? summarize(allScores, false) : undefined;
  if (overall) {
    printComparison('overall mean', overall);
    printComparison('overall worst', summarize(allScores, true));
  }
  const missing = (mapper: Mapper, key: 'precision' | 'recall') => allScores.filter(score => score[mapper][key] === null).length;
  console.log(`Undefined occupancy scores count as zero in this table (base ${missing('baseline', 'precision')}/${missing('baseline', 'recall')}, slam ${missing('slam', 'precision')}/${missing('slam', 'recall')} precision/recall scores missing).`);
  if (overall) {
    console.log('Worst rows use maximum ATE and CPU time and minimum precision, recall, and calibration for each mapper.');
    const reduction = ateReduction(overall);
    const precisionOk = overall.slam.precision >= overall.baseline.precision;
    const recallOk = overall.slam.recall >= overall.baseline.recall;
    const passed = reduction >= REQUIRED_ATE_REDUCTION_PERCENT && precisionOk && recallOk;
    console.log(`Doc 07 §12 simulator criterion: ${passed ? 'MET' : 'NOT MET'} (overall means; require ≥ ${REQUIRED_ATE_REDUCTION_PERCENT}% ATE reduction and no drop in either occupancy metric).`);
    console.log(`ATE reduction ${reduction.toFixed(1)}%; SLAM meanPose ATE ${overall.slam.meanAte!.toFixed(3)} m; occupancy precision ${precisionOk ? 'did not decrease' : 'decreased'}, recall ${recallOk ? 'did not decrease' : 'decreased'}. Real-session review is separate.`);
  } else {
    checkAutonomySmoke();
    console.log(`Passed ${allScores.length} scenarios (simulator and mapper determinism; decoded/RX parity for both mappers; no accuracy threshold).`);
  }
}

function compare(room: Room, seed: number): Comparison {
  const label = `${room.name} seed ${seed}`;
  const session = simulateSession(room, seed, DURATION_MS, !exitCheck);
  const repeated = exitCheck ? undefined : simulateSession(room, seed, DURATION_MS, true);
  if (repeated && JSON.stringify(session) !== JSON.stringify(repeated)) {
    throw new Error(`${label}: simulator output is not deterministic`);
  }
  return {
    baseline: runMapper('baseline', session.lines, session.truth, repeated?.lines, label),
    slam: runMapper('slam', session.lines, session.truth, repeated?.lines, label),
  };
}

function runMapper(
  mapper: Mapper, lines: SessionLine[], truth: TruthData, repeatedLines: SessionLine[] | undefined, label: string,
): Score {
  const decoded = replay(lines, { mapper, emitFrames: !exitCheck });
  if (!decoded.collisionCount) throw new Error(`${label}: missing collision`);
  if (repeatedLines) {
    const expected = replayFingerprint(decoded);
    const repeated = replay(repeatedLines, { mapper });
    if (replayFingerprint(repeated) !== expected) {
      throw new Error(`${label} ${mapper}: replay is not deterministic`);
    }
    const fromRx = replay(lines, { mapper, fromRx: true });
    if (fromRx.rxErrors || replayFingerprint(fromRx) !== expected) {
      throw new Error(`${label} ${mapper}: decoded replay and RX replay disagree`);
    }
  }
  const { ateRmseM: ate, meanAteRmseM: meanAte, occupancyPrecision: precision, occupancyRecall: recall, calibration } =
    computeMetrics(decoded.snapshot, decoded.trajectory, truth, decoded.meanTrajectory);
  if (ate === null || (mapper === 'slam' && (calibration === null || meanAte === null))) {
    throw new Error(`${label} ${mapper}: incomplete trajectory metrics`);
  }
  return { ate, meanAte, precision, recall, calibration, msPerTick: decoded.elapsedMs / decoded.tickCount };
}

function replayFingerprint({ elapsedMs: _elapsedMs, snapshot, ...state }: ReplayResult): string {
  return JSON.stringify({ ...state, snapshot: snapshotJson(snapshot) });
}

function summarize(scores: Comparison[], worst: boolean): ComparisonSummary {
  function aggregate(mapper: Mapper): SummaryScore {
    const runs = scores.map(score => score[mapper]);
    const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
    const high = worst ? (values: number[]) => Math.max(...values) : mean;
    const low = worst ? (values: number[]) => Math.min(...values) : mean;
    return {
      ate: high(runs.map(run => run.ate)), meanAte: mapper === 'slam' ? high(runs.map(run => run.meanAte!)) : null,
      precision: low(runs.map(run => run.precision ?? 0)),
      recall: low(runs.map(run => run.recall ?? 0)), msPerTick: high(runs.map(run => run.msPerTick)),
      calibration: mapper === 'slam' ? low(runs.map(run => run.calibration!)) : null,
    };
  }
  return { baseline: aggregate('baseline'), slam: aggregate('slam') };
}

function ateReduction({ baseline, slam }: Comparison): number {
  return (1 - slam.ate / baseline.ate) * 100;
}

function printComparison(label: string, scores: ComparisonSummary): void {
  const { baseline, slam } = scores;
  const occupancy = (score: SummaryScore) => `${score.precision.toFixed(3)}/${score.recall.toFixed(3)}`;
  console.log(tableRow(label, baseline.ate.toFixed(3), slam.ate.toFixed(3), `${ateReduction(scores).toFixed(1)}%`,
    occupancy(baseline), occupancy(slam), slam.calibration?.toFixed(3) ?? 'n/a',
    `${baseline.msPerTick.toFixed(4)}/${slam.msPerTick.toFixed(4)}`));
}

function tableRow(label: string, ...cells: string[]): string {
  const widths = [12, 12, 8, 13, 13, 8, 17];
  return [label.padEnd(22), ...cells.map((cell, i) => cell.padStart(widths[i] ?? 0))].join('  ');
}
