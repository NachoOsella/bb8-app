/**
 * Training data for the drive-dynamics estimator (doc 20 §4).
 *
 *   bun tools/ml/assist/generate.ts --split train --layouts 0:240 --robots 6 --minutes 2 \
 *       --out tools/ml/data/assist [--shard 0/2]
 *
 * Each layout (rooms.ts split seeds, so train/val/test never share a room) is driven by the scripted joystick
 * user with random stick jiggles, one robot per randomized dynamics draw (randomDynamicsForSeed), cycling the
 * driving mode over raw joystick, the reactive rule and the nominal predictive assist, on the true map or a live
 * map. Every 5th 10 Hz tick with a full 3 s window becomes one sample: the 210 features and the 11 normalized
 * true parameters. Writes <out>/<split>/part-<first layout>-<shard>.{x.bin,y.bin,json} (little-endian float32).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ESTIMATOR_INPUT, ESTIMATOR_OUTPUT } from '../../../app/src/brain/assist/estimator';
import { generateRoom, isSplit, layoutSeed, mixSeed, randomDynamicsForSeed, randomNoise, type Split } from '../common/rooms';
import { buildLayout, runDrive, type AssistKind, type DriveSamples, type MapKind } from './drive';

const ROOT = resolve(import.meta.dir, '../../..');
const MODES: readonly AssistKind[] = ['raw', 'reactive', 'nominal'];

function arg(name: string, fallback?: string): string {
  const k = Bun.argv.indexOf(`--${name}`);
  const v = k >= 0 ? Bun.argv[k + 1] : fallback;
  if (v === undefined) throw new Error(`--${name} is required`);
  return v;
}

const split = arg('split', 'train');
if (!isSplit(split)) throw new Error('--split must be train, val or test');
const [from, to] = arg('layouts', '0:240').split(':').map(Number) as [number, number];
const robots = Number(arg('robots', '6'));
const minutes = Number(arg('minutes', '2'));
const out = resolve(ROOT, arg('out', 'tools/ml/data/assist'), split);
const [shard, shards] = arg('shard', '0/1').split('/').map(Number) as [number, number];
mkdirSync(out, { recursive: true });

const samples: DriveSamples = { x: [], y: [] };
const t0 = performance.now();
let episodes = 0;
for (let index = from; index < to; index++) {
  if (index % shards !== shard) continue;
  const seed = layoutSeed(split as Split, index);
  const room = generateRoom(seed);
  const layout = buildLayout(room, mixSeed(seed, 11));
  for (let r = 0; r < robots; r++) {
    const robotSeed = mixSeed(seed, 100 + r);
    const assist = MODES[(index + r) % MODES.length]!;
    const map: MapKind = (index + r) % 2 === 0 ? 'truth' : 'live';
    runDrive({
      layout, simSeed: robotSeed, userSeed: mixSeed(robotSeed, 1), dynamics: randomDynamicsForSeed(robotSeed),
      noise: randomNoise(seed), assist, map, durationS: minutes * 60, jiggle: true, sampleEvery: 5,
    }, samples);
    episodes++;
  }
  if ((index - from) % 20 === shard) console.log(`layout ${index}: ${samples.x.length} samples, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
}

const n = samples.x.length;
const x = new Float32Array(n * ESTIMATOR_INPUT);
const y = new Float32Array(n * ESTIMATOR_OUTPUT);
samples.x.forEach((row, k) => x.set(row, k * ESTIMATOR_INPUT));
samples.y.forEach((row, k) => y.set(row, k * ESTIMATOR_OUTPUT));
const name = `part-${from}-${String(shard).padStart(2, '0')}`;
writeFileSync(resolve(out, `${name}.x.bin`), new Uint8Array(x.buffer));
writeFileSync(resolve(out, `${name}.y.bin`), new Uint8Array(y.buffer));
const wallS = (performance.now() - t0) / 1000;
writeFileSync(resolve(out, `${name}.json`), JSON.stringify({ split, layouts: [from, to], shard, shards, robots, minutes, episodes, samples: n, wallS }, null, 2) + '\n');
console.log(`${split} shard ${shard}/${shards}: ${episodes} episodes, ${n} samples, ${wallS.toFixed(0)} s`);
