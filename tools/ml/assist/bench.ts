/**
 * Inference latency for assisted driving (doc 20 §7): the dynamics estimator's forward pass and one full assist
 * decision (clearance field from the map + every candidate rollout), in Bun on this machine.
 *
 *   bun tools/ml/assist/bench.ts [--model tools/ml/artifacts/dynamics-estimator] [--runs 2000]
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ClearanceField } from '../../../app/src/brain/assist/clearance';
import { denormalizeDynamics, ESTIMATOR_INPUT, ESTIMATOR_OUTPUT } from '../../../app/src/brain/assist/estimator';
import { PredictiveAssist } from '../../../app/src/brain/assist/PredictiveAssist';
import { createDynamicsEstimator, decodeModelBundle } from '../../../app/src/brain/ml';
import { createRng } from '../../../app/src/shared/rng';
import { generateRoom, layoutSeed } from '../common/rooms';
import { premappedGrid } from './drive';

const ROOT = resolve(import.meta.dir, '../../..');
const arg = (name: string, fallback: string) => {
  const k = Bun.argv.indexOf(`--${name}`);
  return k >= 0 ? Bun.argv[k + 1]! : fallback;
};
const dir = resolve(ROOT, arg('model', 'tools/ml/artifacts/dynamics-estimator'));
const runs = Number(arg('runs', '2000'));

const bundle = decodeModelBundle(JSON.parse(readFileSync(resolve(dir, 'manifest.json'), 'utf8')), new Uint8Array(readFileSync(resolve(dir, 'weights.bin'))));
if (!bundle.ok) throw new Error(bundle.error);
const model = createDynamicsEstimator(bundle.value);
if (!model.ok) throw new Error(model.error);
const est = model.value;
const rng = createRng(3);
const input = new Float32Array(ESTIMATOR_INPUT).map(() => rng() * 2 - 1);
const output = new Float32Array(ESTIMATOR_OUTPUT);

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return { p50: s[Math.floor(0.5 * s.length)]!, p95: s[Math.floor(0.95 * s.length)]!, max: s[s.length - 1]! };
};
const time = (fn: () => void) => {
  for (let k = 0; k < 200; k++) fn(); // warm-up (JIT)
  const out: number[] = [];
  for (let k = 0; k < runs; k++) {
    const t0 = Bun.nanoseconds();
    fn();
    out.push((Bun.nanoseconds() - t0) / 1e6);
  }
  return stats(out);
};

const forward = time(() => est.forward(input, output));
// A saved-room map (4 min of classic Explore) of a cluttered test room, as dense as the app sees.
const room = generateRoom(layoutSeed('test', 4));
const grid = premappedGrid(room, 1);
const assist = new PredictiveAssist();
let k = 0;
const decision = time(() => {
  const obs = { x: 0.3 + 0.4 * rng(), y: 0.3 + 0.4 * rng(), theta: rng() * 6.28 - 3.14, vx: 0.3 * rng(), vy: 0.1 * rng() };
  const field = ClearanceField.fromGrid(grid, obs.x, obs.y);
  est.forward(input, output);
  const params = denormalizeDynamics(output);
  const d = assist.decide(k * 100, true, 85, obs.theta, obs, field, params);
  assist.noteSent(k++ * 100, d.speed, d.theta, d.go);
});
const sizeKb = bundle.value.manifest.weights.byteLength / 1024;
console.log(JSON.stringify({
  model: { parameters: est.parameterCount, weightsKb: Number(sizeKb.toFixed(1)), workspaceBytes: est.workspaceBytes },
  estimatorForwardMs: forward, decisionMs: decision, runs, bun: Bun.version,
}, null, 2));
