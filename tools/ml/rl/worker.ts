/**
 * Bun rollout worker, protocol bb8-rl-rollout v1 (doc 18 §4).
 *
 *   bun tools/ml/rl/worker.ts <job.json>
 *
 * Runs `episodeCount` complete simulator episodes with a frozen exported policy and writes them to
 * `job.output` as records: u32 little-endian header byte length, the episode header JSON (UTF-8),
 * then the packed little-endian payload described by `header.arrays` (observations f32 [T+1,685],
 * actions u8 [T], rewards f32 [T], oldLogProb f32 [T], terminated u8 [T]), concatenated without
 * padding. A one-line JSON summary goes to stdout. Python (ppo.py) never calls Bun per step.
 *
 * Job fields: format 'bb8-rl-rollout', schemaVersion 1, featureVersion, actionSetVersion, rewardVersion,
 * policyVersion, policySha256 (null only for selection 'teacher' without a policy), policyDir,
 * baseSeed, workerIndex, scenarioId, episodeCount, firstEpisodeOrdinal, layouts {split, first, count},
 * selection 'sample' | 'argmax' | 'teacher', seeding 'policy' | 'fixed', rewardConfig, predicted
 * 'auto' | 'off' | 'force', output, and optional maxDurationMs.
 *
 * Episode seeds: 'policy' seeding derives mix(mix(mix(baseSeed, policyVersion), workerIndex), ordinal);
 * 'fixed' seeding (validation and test suites) uses policyVersion 0 and worker 0 so every policy sees the
 * same episodes. The layout is layouts.first + ordinal % layouts.count ('fixed') or + seed % count.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ACTION_SET_VERSION, EXPLORE_ACTIONS, OBSERVATION, POLICY_FEATURE_VERSION, SCALAR } from '../../../app/src/brain/behaviors';
import { argmax, createExplorePolicy, decodeModelBundle, logSoftmax, sampleCategorical, type ExplorePolicyModel } from '../../../app/src/brain/ml';
import { wrapRad } from '../../../app/src/shared/angles';
import { createRng } from '../../../app/src/shared/rng';
import { isSplit, layoutSeed, mixSeed, type Split } from '../common/rooms';
import { DEFAULT_REWARD_PATH, loadCompleter, loadRewardConfig, runEpisode, type EpisodeMetrics } from './env';

export const ROLLOUT_FORMAT = 'bb8-rl-rollout';
export const EPISODE_FORMAT = 'bb8-rl-episode';
export const SCHEMA_VERSION = 1;
const SAMPLE_STREAM = 3;
const ROOT = resolve(import.meta.dir, '../../..');

export type Selection = 'sample' | 'argmax' | 'teacher';
export type RolloutJob = {
  format: typeof ROLLOUT_FORMAT;
  schemaVersion: 1;
  featureVersion: number;
  actionSetVersion: number;
  rewardVersion: number;
  policyVersion: number;
  policySha256: string | null;
  policyDir?: string;
  baseSeed: number;
  workerIndex: number;
  scenarioId: string;
  episodeCount: number;
  firstEpisodeOrdinal: number;
  layouts: { split: Split; first: number; count: number };
  selection: Selection;
  seeding: 'policy' | 'fixed';
  rewardConfig?: string;
  predicted?: 'auto' | 'off' | 'force';
  /** SHA-256 of the map completer weights the trainer started with; a changed artifact mid-run fails the job. */
  mapCompleterSha256?: string | null;
  output: string;
  maxDurationMs?: number;
};

export function episodeSeedFor(job: Pick<RolloutJob, 'baseSeed' | 'policyVersion' | 'workerIndex' | 'seeding'>, ordinal: number): number {
  const policyVersion = job.seeding === 'fixed' ? 0 : job.policyVersion;
  const workerIndex = job.seeding === 'fixed' ? 0 : job.workerIndex;
  return mixSeed(mixSeed(mixSeed(job.baseSeed, policyVersion), workerIndex), ordinal);
}

/**
 * Behavior-cloning teacher, a function of the observation only: at a contact (contact age 0) follow the wall with
 * the classic side rule (chooseWallFollowSide, from the nearest-frontier and contact bearings), otherwise go to the
 * highest-gain frontier (GoToLargestFrontier beat nearest-frontier and the classic ranking as a teacher in smoke runs).
 */
export function teacherAction(observation: Float32Array): number {
  if (observation[SCALAR.collisionAge] !== 0) return 1;
  const frontierDistance = observation[SCALAR.nearestFrontierDistance]!;
  const toward = observation[SCALAR.nearestFrontierBearing]! * Math.PI;
  if (frontierDistance >= 1 && toward === 0) return 3;
  const impact = observation[SCALAR.lastCollisionBearing]! * Math.PI;
  const leftError = Math.abs(wrapRad(toward - (impact - Math.PI / 2)));
  const rightError = Math.abs(wrapRad(toward - (impact + Math.PI / 2)));
  return rightError < leftError ? 4 : 3;
}

function fail(message: string): never {
  throw new Error(`rollout job: ${message}`);
}

function parseJob(raw: unknown): RolloutJob {
  if (typeof raw !== 'object' || raw === null) fail('not an object');
  const job = raw as RolloutJob;
  if (job.format !== ROLLOUT_FORMAT || job.schemaVersion !== SCHEMA_VERSION) fail(`unsupported format ${String(job.format)} v${String(job.schemaVersion)}`);
  if (job.featureVersion !== POLICY_FEATURE_VERSION) fail(`featureVersion ${job.featureVersion} is not ${POLICY_FEATURE_VERSION}`);
  if (job.actionSetVersion !== ACTION_SET_VERSION) fail(`actionSetVersion ${job.actionSetVersion} is not ${ACTION_SET_VERSION}`);
  for (const key of ['policyVersion', 'baseSeed', 'workerIndex', 'episodeCount', 'firstEpisodeOrdinal'] as const) {
    if (!Number.isSafeInteger(job[key]) || job[key] < 0) fail(`${key} must be a non-negative integer`);
  }
  if (!['sample', 'argmax', 'teacher'].includes(job.selection)) fail(`selection ${String(job.selection)}`);
  if (job.seeding !== 'policy' && job.seeding !== 'fixed') fail(`seeding ${String(job.seeding)}`);
  const { split, first, count } = job.layouts ?? {};
  if (!isSplit(split) || !Number.isSafeInteger(first) || !Number.isSafeInteger(count) || first < 0 || count <= 0) fail('layouts');
  if (typeof job.output !== 'string' || !job.output) fail('output');
  if (job.selection !== 'teacher' && (typeof job.policySha256 !== 'string' || !job.policyDir)) fail('a policy is required');
  return job;
}

/** Loads and validates an exported explore-policy directory; `sha256`, when given, must match the weights. */
export function loadPolicy(dir: string, sha256?: string): ExplorePolicyModel {
  const manifest = JSON.parse(readFileSync(resolve(dir, 'manifest.json'), 'utf8')) as { metadata?: { actionSetVersion?: unknown } };
  const weights = new Uint8Array(readFileSync(resolve(dir, 'weights.bin')));
  const bundle = decodeModelBundle(manifest, weights);
  if (!bundle.ok) fail(`policy: ${bundle.error}`);
  if (sha256 !== undefined && bundle.value.manifest.weights.sha256 !== sha256) fail(`policy hash ${bundle.value.manifest.weights.sha256} is not ${sha256}`);
  const actionSet = manifest.metadata?.actionSetVersion;
  if (actionSet !== undefined && actionSet !== ACTION_SET_VERSION) fail(`policy actionSetVersion ${String(actionSet)}`);
  const model = createExplorePolicy(bundle.value);
  if (!model.ok) fail(`policy: ${model.error}`);
  return model.value;
}

type ArrayDescriptor = { name: string; dtype: 'float32' | 'uint8'; shape: number[]; offsetBytes: number; byteLength: number };

export function runJob(job: RolloutJob): { episodes: number; transitions: number; wallSeconds: number; metrics: EpisodeMetrics[] } {
  const started = performance.now();
  const reward = loadRewardConfig(job.rewardConfig ? resolve(ROOT, job.rewardConfig) : DEFAULT_REWARD_PATH);
  if (reward.rewardVersion !== job.rewardVersion) fail(`rewardVersion ${job.rewardVersion} is not the config's ${reward.rewardVersion}`);
  const policy = job.policyDir && job.policySha256 ? loadPolicy(resolve(ROOT, job.policyDir), job.policySha256) : undefined;
  const predictedMode = job.predicted ?? 'auto';
  const completer = predictedMode === 'off' ? undefined : loadCompleter();
  if (completer && job.mapCompleterSha256 && completer.meta.sha256 !== job.mapCompleterSha256) {
    fail(`map completer ${completer.meta.sha256} is not the run's ${job.mapCompleterSha256}`);
  }
  const logits = new Float32Array(EXPLORE_ACTIONS.length);
  const logProbs = new Float32Array(EXPLORE_ACTIONS.length);
  const records: Uint8Array[] = [];
  const metrics: EpisodeMetrics[] = [];
  let transitions = 0;

  for (let k = 0; k < job.episodeCount; k++) {
    const ordinal = job.firstEpisodeOrdinal + k;
    const episodeSeed = episodeSeedFor(job, ordinal);
    const index = job.layouts.first + (job.seeding === 'fixed' ? ordinal : episodeSeed) % job.layouts.count;
    const layout = layoutSeed(job.layouts.split, index);
    const rng = createRng(mixSeed(episodeSeed, SAMPLE_STREAM));
    const observations: Float32Array[] = [];
    const actions: number[] = [];
    const oldLogProb: number[] = [];
    const result = runEpisode({
      layoutSeed: layout, episodeSeed, reward, completer, allowUntrainedCompleter: predictedMode === 'force',
      maxDurationMs: job.maxDurationMs,
      decide: observation => {
        observations.push(observation.slice());
        let action: number;
        let logProb = 0;
        if (policy) policy.forward(observation, logits);
        if (job.selection === 'sample') {
          ({ action, logProb } = sampleCategorical(logits, rng));
        } else {
          action = job.selection === 'argmax' ? argmax(logits) : teacherAction(observation);
          if (policy) {
            logSoftmax(logits, logProbs);
            logProb = logProbs[action]!;
          }
        }
        actions.push(action);
        oldLogProb.push(logProb);
        return action;
      },
    });
    const T = actions.length;
    if (result.rewards.length !== T) throw new Error(`episode ${ordinal}: ${result.rewards.length} rewards for ${T} actions`);
    observations.push(result.finalObservation);
    metrics.push(result.metrics);
    transitions += T;

    const N = OBSERVATION.size;
    const arrays: ArrayDescriptor[] = [];
    let offset = 0;
    const add = (name: string, dtype: ArrayDescriptor['dtype'], shape: number[]) => {
      const byteLength = shape.reduce((a, b) => a * b, 1) * (dtype === 'float32' ? 4 : 1);
      arrays.push({ name, dtype, shape, offsetBytes: offset, byteLength });
      offset += byteLength;
    };
    add('observations', 'float32', [T + 1, N]);
    add('actions', 'uint8', [T]);
    add('rewards', 'float32', [T]);
    add('oldLogProb', 'float32', [T]);
    add('terminated', 'uint8', [T]);
    const payload = new Uint8Array(offset);
    const view = new DataView(payload.buffer);
    const [obsA, actA, rewA, lpA, termA] = arrays as [ArrayDescriptor, ArrayDescriptor, ArrayDescriptor, ArrayDescriptor, ArrayDescriptor];
    for (let s = 0; s <= T; s++) {
      const o = observations[s]!;
      for (let f = 0; f < N; f++) view.setFloat32(obsA.offsetBytes + 4 * (s * N + f), o[f]!, true);
    }
    for (let s = 0; s < T; s++) {
      view.setUint8(actA.offsetBytes + s, actions[s]!);
      view.setFloat32(rewA.offsetBytes + 4 * s, result.rewards[s]!, true);
      view.setFloat32(lpA.offsetBytes + 4 * s, oldLogProb[s]!, true);
      view.setUint8(termA.offsetBytes + s, s === T - 1 && result.terminated ? 1 : 0);
    }
    const header = {
      format: EPISODE_FORMAT, schemaVersion: SCHEMA_VERSION,
      episodeId: `${job.scenarioId}/p${job.policyVersion}/w${job.workerIndex}/e${ordinal}`,
      episodeOrdinal: ordinal, episodeSeed, layoutSeed: layout, scenarioId: `${job.scenarioId}:${job.layouts.split}:${layout}`,
      policyVersion: job.policyVersion, policySha256: job.policySha256,
      featureVersion: POLICY_FEATURE_VERSION, actionSetVersion: ACTION_SET_VERSION, rewardVersion: reward.rewardVersion,
      selection: job.selection, stepCount: T, truncated: !result.terminated, byteOrder: 'little-endian',
      payloadBytes: payload.byteLength, arrays, metrics: result.metrics,
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, headerBytes.byteLength, true);
    records.push(length, headerBytes, payload);
  }
  const total = records.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of records) {
    out.set(part, at);
    at += part.byteLength;
  }
  writeFileSync(resolve(ROOT, job.output), out);
  return { episodes: job.episodeCount, transitions, wallSeconds: (performance.now() - started) / 1000, metrics };
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) {
    console.error('usage: bun tools/ml/rl/worker.ts <job.json>');
    process.exit(2);
  }
  try {
    const job = parseJob(JSON.parse(readFileSync(path, 'utf8')));
    const { episodes, transitions, wallSeconds } = runJob(job);
    console.log(JSON.stringify({ ok: true, workerIndex: job.workerIndex, episodes, transitions, wallSeconds }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
