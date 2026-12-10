import { WORLDS } from '../app/src/sim/worlds';
import { RoomGeometry } from '../app/src/sim/geometry';
import { computeMetrics } from './replay/metrics';
import { replay, snapshotJson } from './replay/run';
import { simulateSession } from './sim/session';

const SEEDS = [1, 2, 3, 4, 5];
const DURATION_MS = 60_000;
console.log('world              mean ATE (m)   mean precision   mean recall');
for (const room of Object.values(WORLDS)) {
  if (new RoomGeometry(room).surface(room.home.x, room.home.y, 0.10)) {
    throw new Error(`${room.name}: insufficient clearance at home`);
  }
  const scores = SEEDS.map(seed => {
    const { lines, truth } = simulateSession(room, seed, DURATION_MS, true);
    const decoded = replay(lines);
    const fromRx = replay(lines, { fromRx: true });
    const label = `${room.name} seed ${seed}`;
    const repeated = simulateSession(room, seed, DURATION_MS, true);
    if (JSON.stringify({ lines, truth }) !== JSON.stringify(repeated)) {
      throw new Error(`${label}: simulator output is not deterministic`);
    }
    if (fromRx.rxErrors || !decoded.collisionCount || fromRx.collisionCount !== decoded.collisionCount ||
        snapshotJson(fromRx.snapshot) !== snapshotJson(decoded.snapshot) ||
        JSON.stringify(fromRx.trajectory) !== JSON.stringify(decoded.trajectory)) {
      throw new Error(`${label}: decoded replay and RX replay disagree or missing collision`);
    }
    const score = computeMetrics(decoded.snapshot, decoded.trajectory, truth);
    if (score.ateRmseM === null || score.occupancyPrecision === null || score.occupancyRecall === null) {
      throw new Error(`${label}: incomplete metrics`);
    }
    return score;
  });
  const mean = (key: 'ateRmseM' | 'occupancyPrecision' | 'occupancyRecall') =>
    (scores.reduce((sum, score) => sum + score[key]!, 0) / scores.length).toFixed(3);
  console.log(`${room.name.padEnd(19)}${mean('ateRmseM').padStart(12)}${mean('occupancyPrecision').padStart(17)}${mean('occupancyRecall').padStart(14)}`);
}
console.log('Passed 30 scenarios (determinism and RX parity; no accuracy threshold).');
