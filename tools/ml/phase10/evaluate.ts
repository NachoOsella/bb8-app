import { Worker, parentPort, workerData } from 'node:worker_threads';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createRng } from '../../../app/src/shared/rng';
import { argmax } from '../../../app/src/brain/ml';
import { createSpatialPolicyState, resetSpatialPolicyState } from '../../../app/src/brain/ml/phase10Index';
import { unpackSpatialObservationV2 } from '../../../app/src/brain/autonomy/spatialObservationV2';
import { loadCompleter } from '../rl/env';
import { loadPolicy } from '../rl/worker';
import { offlineMap, offlinePolicy, offlineSpatialPolicy } from './models';
import { MAX_SCENARIO_STAGE } from './scenarios';
import {
  REWARD_VERSION,
  bestCandidate,
  mission,
  type CausalFailureCode,
  type DoorwayFunnelSummary,
  type MissionOptions,
  type RawHomeEtaSummary,
} from './mission';

const { values } = parseArgs({
  args: workerData?.args ?? process.argv.slice(2),
  options: {
    workers: { type: 'string', default: '1' },
    episodes: { type: 'string', default: '10' },
    stages: { type: 'string', default: '1,2,3,4,5,6,7,8,9,10' },
    noise: { type: 'string' },
    'battery-seconds': { type: 'string' },
    'false-contact-rate': { type: 'string' },
    out: { type: 'string' },
    test: { type: 'boolean' },
    policy: { type: 'string' },
    'spatial-policy': { type: 'string' },
    map: { type: 'string' },
    'previous-policy': { type: 'string' },
    'previous-map': { type: 'string' },
    seconds: { type: 'string' },
    v1: { type: 'boolean' },
    variants: { type: 'string' },
    ablate: { type: 'string' },
    'seed-start': { type: 'string', default: '0' },
  },
});

const episodes = Number(values.episodes);
const seedStart = Number(values['seed-start']);
const stages = values.stages!.split(',').map(Number);
const split = values.test ? 'test' : 'val';
const impactNoiseDeg = values.noise === undefined ? undefined : Number(values.noise);
const batteryRuntimeMs = values['battery-seconds'] === undefined ? undefined : 1000 * Number(values['battery-seconds']);
const falseContactRate = values['false-contact-rate'] === undefined ? undefined : Number(values['false-contact-rate']);
const maxDurationMs = values.seconds === undefined ? undefined : 1000 * Number(values.seconds);

if (
  !Number.isInteger(episodes) || episodes < 1 || !Number.isInteger(seedStart) || seedStart < 0 || seedStart + episodes > 166666
  || new Set(stages).size !== stages.length || stages.some(s => !Number.isInteger(s) || s < 1 || s > MAX_SCENARIO_STAGE)
  || (impactNoiseDeg !== undefined && !(impactNoiseDeg >= 0 && impactNoiseDeg <= 360))
  || (batteryRuntimeMs !== undefined && !(batteryRuntimeMs >= 15_000 && batteryRuntimeMs <= 960_000))
  || (falseContactRate !== undefined && !(falseContactRate >= 0 && falseContactRate <= 1))
  || (maxDurationMs !== undefined && !(maxDurationMs > 0 && maxDurationMs <= 960000))
) {
  throw new Error('Invalid evaluation options');
}

type Row = {
  stage: number;
  seed: number;
  variant: string;
  success: boolean;
  metrics: Record<string, number>;
  familyId?: string;
  canonicalSignature?: string;
  usefulZonesAndHome: boolean;
  primaryFailureCode: CausalFailureCode;
  secondaryFailureFlags: readonly CausalFailureCode[];
  doorwayFunnel?: DoorwayFunnelSummary;
  rawHomeEtaS?: RawHomeEtaSummary;
};

const rows: Row[] = [];
// Phase 11 ablations (doc 25). heuristic-p10 is the frozen pre-Phase-11 planner (commit ee3f506,
// tools/ml/phase10/p10); heuristic-<feature> is the full planner minus that one feature;
// heuristic-p11-off turns every switch off in the current planner, whose 11B scoring and pool remain.
const variants: Record<string, () => MissionOptions> = {
  'classic-raw': () => ({ classic: true, localization: false }),
  classic: () => ({ classic: true }),
  'heuristic-p10': () => ({ planner: 'p10' }),
  'heuristic-p11-off': () => ({
    useUnifiedHomePlan: false, useLookahead: false, useZoneGraphRouting: false, useRecoveryLadder: false,
  }),
  'heuristic-legacy': () => ({ useUnifiedHomePlan: false }),
  'heuristic-lookahead': () => ({ useLookahead: false }),
  'heuristic-zonegraph': () => ({ useZoneGraphRouting: false }),
  'heuristic-recovery': () => ({ useRecoveryLadder: false }),
  heuristic: () => ({ useUnifiedHomePlan: true }),
};

const map = values.map ? offlineMap(values.map) : undefined;
const model = values.policy ? offlinePolicy(values.policy) : undefined;
const spatial = values['spatial-policy'] ? offlineSpatialPolicy(values['spatial-policy']) : undefined;
if (map && !model && !spatial) throw new Error('--map requires --policy or --spatial-policy');
const ablations = values.ablate?.split(',') ?? [];
if (ablations.some(name => (name !== 'map' && name !== 'memory') || !model || (name === 'map' && !map))) {
  throw new Error('Ablations need the frozen model pair: --ablate map,memory');
}
if (model) {
  if ((model.manifest.metadata?.mapV2Sha256 ?? null) !== (map?.manifest.weights.sha256 ?? null)) {
    throw new Error('Provide the exact geometry model used for policy training');
  }
  function gru(useMap: boolean, useMemory: boolean): MissionOptions {
    model!.reset();
    return {
      map: useMap ? map : undefined,
      choose: frame => {
        if (!useMemory) model!.reset();
        return model!.decide(Float32Array.from(frame.features), Uint8Array.from(frame.mask));
      },
    };
  }
  variants.gru = () => gru(true, true);
  if (ablations.includes('map')) variants['gru-no-map'] = () => gru(false, true);
  if (ablations.includes('memory')) variants['gru-reset-memory'] = () => gru(true, false);
}

// Spatial Policy v2: the bridge builds the same packed observation the trainer saw and the
// pure-TypeScript model decides. A failed step keeps the hidden state and falls back to the heuristic.
let spatialFallbacks = 0;
if (spatial) {
  const meta = spatial.manifest.metadata ?? {};
  const trainedMap = meta.mapV2Sha256 ?? null;
  if (trainedMap !== null && map?.manifest.weights.sha256 !== trainedMap) {
    throw new Error('Provide the exact geometry model used for spatial policy training (--map)');
  }
  const orientation = meta.patchOrientation === 'world' ? 'world' : 'robot';
  const state = createSpatialPolicyState();
  const logits = new Float32Array(12);
  variants['spatial-v2'] = () => {
    resetSpatialPolicyState(state);
    return {
      map: trainedMap !== null ? map : undefined,
      observationV2: orientation,
      choose: frame => {
        const result = spatial.step(unpackSpatialObservationV2(frame.obsV2!), state, logits);
        if (result.ok) return result.value.action;
        spatialFallbacks++;
        return bestCandidate(frame.features, frame.mask);
      },
    };
  };
}

const previous = values['previous-policy'] ? offlinePolicy(values['previous-policy']) : undefined;
const previousMap = values['previous-map'] ? offlineMap(values['previous-map']) : undefined;
if (previous || previousMap) {
  if (!previous || !previousMap || previous.manifest.metadata?.mapV2Sha256 !== previousMap.manifest.weights.sha256) {
    throw new Error('Supply a matched --previous-policy and --previous-map pair');
  }
  variants.previous = () => {
    previous.reset();
    return {
      map: previousMap,
      choose: frame => previous.decide(Float32Array.from(frame.features), Uint8Array.from(frame.mask)),
    };
  };
}

if (values.v1) {
  const policy = loadPolicy(resolve(import.meta.dir, '../artifacts/explore-policy'));
  const completer = loadCompleter();
  if (!completer || completer.untrained) throw new Error('Phase 9 requires the trained completer');
  const logits = new Float32Array(7);
  variants.v1 = () => ({
    baseline: {
      completer,
      decide: obs => {
        policy.forward(obs, logits);
        return argmax(logits);
      },
    },
  });
}

// Without --variants: the historical set plus any model variants; ablations run only when named.
const ablationOnly = new Set(['heuristic-p10', 'heuristic-p11-off', 'heuristic-lookahead', 'heuristic-zonegraph', 'heuristic-recovery']);
const chosen = values.variants?.split(',') ?? Object.keys(variants).filter(k => !ablationOnly.has(k));
if (!chosen.length || new Set(chosen).size !== chosen.length || chosen.some(k => !Object.hasOwn(variants, k))) {
  throw new Error('Invalid --variants; available: ' + Object.keys(variants).join(','));
}

type Job = { stage: number; seed: number; variant: string };
function evaluate({ stage, seed, variant }: Job): Row {
  const { metrics, success, diagnostics } = mission({ stage, seed, split }, {
    ...variants[variant]!(),
    impactNoiseDeg,
    maxDurationMs,
    batteryRuntimeMs,
    falseContactRate,
    coverageSnapshots: true,
  });
  if (variant.startsWith('heuristic') && !metrics.decisions) {
    throw new Error(`Phase 10 planner (${variant}) never reached a decision`);
  }
  return {
    stage,
    seed,
    variant,
    metrics,
    success,
    familyId: diagnostics?.familyId,
    canonicalSignature: diagnostics?.canonicalSignature,
    usefulZonesAndHome: diagnostics?.usefulZonesAndHome ?? Boolean(metrics.usefulZonesAndHome),
    primaryFailureCode: diagnostics?.primaryFailureCode ?? 'NONE',
    secondaryFailureFlags: diagnostics?.secondaryFailureFlags ?? [],
    doorwayFunnel: diagnostics?.doorwayFunnel,
    rawHomeEtaS: diagnostics?.rawHomeEtaS,
  };
}

const workers = Number(values.workers);
if (!Number.isSafeInteger(workers) || workers < 1) throw new Error('Invalid worker count');
if (parentPort) {
  // Each worker loads the models once. The parent alone computes paired statistics.
  parentPort.on('message', (job: Job) => {
    spatialFallbacks = 0;
    parentPort!.postMessage({ row: evaluate(job), fallbacks: spatialFallbacks });
  });
} else {
  const jobs: Job[] = [];
  for (const stage of stages) {
    for (let seed = seedStart; seed < seedStart + episodes; seed++) {
      for (const variant of chosen) jobs.push({ stage, seed, variant });
    }
  }
  if (workers === 1) {
    for (const job of jobs) rows.push(evaluate(job));
  } else {
    let next = 0;
    const pool = Array.from({ length: Math.min(workers, jobs.length) }, () =>
      new Worker(import.meta.filename, { workerData: { args: process.argv.slice(2) } }));
    try {
      await Promise.all(pool.map(worker => new Promise<void>((resolve, reject) => {
        let index = next++;
        worker.on('error', reject);
        worker.on('exit', code => reject(new Error('Evaluation worker exited early: ' + code)));
        worker.on('message', ({ row, fallbacks }) => {
          rows[index] = row;
          spatialFallbacks += fallbacks;
          index = next++;
          if (index < jobs.length) worker.postMessage(jobs[index]);
          else resolve();
        });
        worker.postMessage(jobs[index]);
      })));
    } finally {
      await Promise.all(pool.map(worker => worker.terminate()));
    }
  }
  report();
}

function report() {
  const summaries = [];
  const tableRows = [];
  for (const stage of stages) {
    for (const variant of chosen) {
      const part = rows.filter(r => r.stage === stage && r.variant === variant);
      const mean = (key: string) => part.reduce((sum, r) => sum + (r.metrics[key] ?? 0), 0) / part.length;
      const worst = part.reduce((a, b) => a.metrics.score! < b.metrics.score! ? a : b);
      const median = (sorted: number[]) => sorted.length
        ? (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2
        : null;
      const times = part.map(r => r.metrics.first80!).filter(t => t >= 0).sort((a, b) => a - b);
      const distances = part.map(r => r.metrics.home!).sort((a, b) => a - b);
      const rawEtaMaxValues = part.map(r => r.rawHomeEtaS?.maxS).filter((v): v is number => v !== null && v !== undefined).sort((a, b) => a - b);
      const rawEtaReturnValues = part.map(r => r.rawHomeEtaS?.firstReturnS).filter((v): v is number => v !== null && v !== undefined).sort((a, b) => a - b);
      const failureCounts: Record<string, number> = {};
      const funnelTotals = {
        totalPortals: 0,
        hadEvidence: 0,
        hadHypothesis: 0,
        hadCandidate: 0,
        survivedTop12: 0,
        selected: 0,
        crossed: 0,
        recordedInMemory: 0,
      };
      for (const r of part) {
        failureCounts[r.primaryFailureCode] = (failureCounts[r.primaryFailureCode] ?? 0) + 1;
        if (r.doorwayFunnel) {
          funnelTotals.totalPortals += r.doorwayFunnel.totalPortals;
          funnelTotals.hadEvidence += r.doorwayFunnel.hadEvidence;
          funnelTotals.hadHypothesis += r.doorwayFunnel.hadHypothesis;
          funnelTotals.hadCandidate += r.doorwayFunnel.hadCandidate;
          funnelTotals.survivedTop12 += r.doorwayFunnel.survivedTop12;
          funnelTotals.selected += r.doorwayFunnel.selected;
          funnelTotals.crossed += r.doorwayFunnel.crossed;
          funnelTotals.recordedInMemory += r.doorwayFunnel.recordedInMemory;
        }
      }
      const baseSummary = {
        stage,
        variant,
        episodes,
        success: part.filter(r => r.success).length / episodes,
        coverage: mean('coverage'),
        precision: mean('precision'),
        contacts: mean('contacts'),
        turnsRad: mean('turns'),
        wallCellsPerContact: mean('wallCellsPerContact'),
        coveragePerMinute: mean('coveragePerMinute'),
        ate: mean('ate'),
        declaredHome: mean('returned'),
        actualHome: mean('actualHome'),
        homeMedianM: median(distances),
        homeP95M: distances[Math.ceil(episodes * 0.95) - 1],
        allZones: part.filter(r => r.metrics.zoneFraction === 1).length / episodes,
        forcedReserve: mean('forcedReserve'),
        forcedNoOptions: mean('forcedNoOptions'),
        voluntaryReturn: mean('voluntaryReturn'),
        zonesAndHome: mean('zonesAndHome'),
        usefulZonesAndHome: mean('usefulZonesAndHome'),
        falseHome: mean('falseHome'),
        stalls: mean('stalls'),
        reached80: times.length / episodes,
        medianTime80Sec: median(times),
        rawHomeEtaMaxMedianS: median(rawEtaMaxValues),
        rawHomeEtaReturnMedianS: median(rawEtaReturnValues),
        rawHomeEtaGt60Missions: part.filter(r => (r.rawHomeEtaS?.gt60Count ?? 0) > 0).length,
        worstSeed: worst.seed,
      };
      tableRows.push(baseSummary);
      summaries.push({
        ...baseSummary,
        primaryFailureCounts: failureCounts,
        doorwayFunnel: funnelTotals,
        rawHomeEtaS: {
          maxS: rawEtaMaxValues.length ? rawEtaMaxValues[rawEtaMaxValues.length - 1]! : null,
          medianMaxS: median(rawEtaMaxValues),
          medianFirstReturnS: median(rawEtaReturnValues),
          gt60Missions: part.filter(r => (r.rawHomeEtaS?.gt60Count ?? 0) > 0).length,
        },
      });
    }
  }

  // Resample each seed with all its stages: stages 1-3 reuse empty-room geometry.
  const pairKeys = [
    'coverage', 'coverage90', 'precision', 'actualHome', 'contacts',
    'zoneFraction', 'home', 'allZones', 'zonesAndHome', 'usefulZonesAndHome',
    'stalls', 'falseHome',
  ];
  const byKey = new Map(rows.map(row => [`${row.variant}:${row.stage}:${row.seed}`, row.metrics]));
  const paired = chosen.filter(variant => variant !== 'heuristic' && chosen.includes('heuristic')).map(variant => {
    const groupDeltas = Array.from({ length: episodes }, (_, index) => {
      const seed = seedStart + index;
      return pairKeys.map(key => stages.reduce((sum, stage) => sum
        + (byKey.get(`${variant}:${stage}:${seed}`)![key] ?? 0)
        - (byKey.get(`heuristic:${stage}:${seed}`)![key] ?? 0), 0) / stages.length);
    });
    const random = createRng(917_380);
    const draws = pairKeys.map(() => [] as number[]);
    for (let b = 0; b < 1000 && episodes >= 2; b++) {
      const total = pairKeys.map(() => 0);
      for (let i = 0; i < episodes; i++) {
        const delta = groupDeltas[Math.floor(random() * episodes)]!;
        delta.forEach((d, j) => { total[j]! += d; });
      }
      total.forEach((v, j) => draws[j]!.push(v / episodes));
    }
    return {
      variant,
      reference: 'heuristic',
      seedClusters: episodes,
      differences: Object.fromEntries(pairKeys.map((key, j) => {
        const sorted = draws[j]!.sort((a, b) => a - b);
        return [key, {
          mean: groupDeltas.reduce((sum, delta) => sum + delta[j]!, 0) / episodes,
          interval95: sorted.length ? [sorted[25], sorted[974]] : null,
        }];
      })),
    };
  });

  if (values.out) {
    writeFileSync(values.out, JSON.stringify({
      previousPolicyHash: previous?.manifest.weights.sha256,
      previousMapHash: previousMap?.manifest.weights.sha256,
      rewardVersion: REWARD_VERSION,
      split,
      seedStart,
      policyHash: model?.manifest.weights.sha256,
      spatialPolicyHash: spatial?.manifest.weights.sha256,
      spatialPolicyFallbacks: spatial ? spatialFallbacks : undefined,
      mapHash: map?.manifest.weights.sha256,
      impactNoiseDeg,
      maxDurationMs,
      batteryRuntimeMs,
      falseContactRate,
      summaries,
      paired,
      rows,
    }, null, 2));
  }
  console.table(tableRows);
}
