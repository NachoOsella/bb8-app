/**
 * Assisted-driving simulator evaluation and gate (doc 20 §5).
 *
 *   bun tools/ml/assist/evaluate.ts [--model tools/ml/artifacts/dynamics-estimator] [--split test]
 *       [--layouts 0:60] [--robots 6] [--minutes 1] [--workers 2] [--maps premapped,live]
 *       [--conditions raw,reactive,nominal,learned,oracle] [--scale 1] [--ideal] [--out tools/ml/runs/assist/eval/<name>]
 *       [--write-gate]
 *
 * Every condition drives the same episodes: layouts from the rooms.ts split (held out from training), one robot
 * per randomized dynamics draw (randomDynamicsForSeed, scale widens the ranges for out-of-range tests), the same
 * scripted user (seeded) and simulator noise. `--ideal` uses the default simulator (no dynamics) instead.
 * Maps: `premapped` = what 4 min of classic Explore mapped (a saved room, Phase 7), `live` = mapping from scratch
 * (only bumped obstacles are known), `truth` = the true room rasterized (upper bound, not a real condition).
 * Reports per map and condition: bumps/min, goals/min, near-miss shares, speed ratio, interventions, safety
 * counters, and paired layout-bootstrap 95% CIs of the ratios to raw joystick and of learned to nominal.
 * `--write-gate` evaluates the gate (doc 20 §5.1) on the main run and records it in the model manifest's
 * metadata (gates.sim, simEvaluation); weights and their SHA-256 do not change.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDynamicsEstimator, decodeModelBundle, type DynamicsEstimatorModel } from '../../../app/src/brain/ml';
import { createRng } from '../../../app/src/shared/rng';
import { generateRoom, isSplit, layoutSeed, mixSeed, randomDynamicsForSeed, randomNoise, type Split } from '../common/rooms';
import { buildLayout, premappedGrid, runDrive, type AssistKind, type DriveMetrics, type MapKind } from './drive';

const ROOT = resolve(import.meta.dir, '../../..');

type Args = {
  model: string; split: Split; layouts: [number, number]; robots: number; minutes: number; workers: number;
  maps: MapKind[]; conditions: AssistKind[]; scale: number; margin?: number; ideal: boolean; out: string; writeGate: boolean;
  shard?: { index: number; count: number; json: string };
};

/** One episode's metrics, keyed by layout index, robot, map and condition. */
type Row = { layout: number; robot: number; map: MapKind; condition: AssistKind; m: Omit<DriveMetrics, 'decideMs'>; decideMs: number[] };

function parseArgs(argv: string[]): Args {
  const a: Args = {
    model: 'tools/ml/artifacts/dynamics-estimator', split: 'test', layouts: [0, 60], robots: 6, minutes: 1, workers: 2,
    maps: ['premapped', 'live'], conditions: ['raw', 'reactive', 'nominal', 'learned', 'oracle'], scale: 1, ideal: false,
    out: 'tools/ml/runs/assist/eval/latest', writeGate: false,
  };
  for (let k = 0; k < argv.length; k++) {
    const flag = argv[k]!;
    const value = () => {
      const next = argv[++k];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === '--model') a.model = value();
    else if (flag === '--split') {
      const s = value();
      if (!isSplit(s)) throw new Error('--split must be train, val or test');
      a.split = s;
    } else if (flag === '--layouts') a.layouts = value().split(':').map(Number) as [number, number];
    else if (flag === '--robots') a.robots = Number(value());
    else if (flag === '--minutes') a.minutes = Number(value());
    else if (flag === '--workers') a.workers = Number(value());
    else if (flag === '--maps') a.maps = value().split(',') as MapKind[];
    else if (flag === '--conditions') a.conditions = value().split(',') as AssistKind[];
    else if (flag === '--scale') a.scale = Number(value());
    else if (flag === '--ideal') a.ideal = true;
    else if (flag === '--margin') a.margin = Number(value());
    else if (flag === '--out') a.out = value();
    else if (flag === '--write-gate') a.writeGate = true;
    else if (flag === '--shard') {
      const [index, count] = value().split('/').map(Number);
      a.shard = { index: index!, count: count!, json: '' };
    } else if (flag === '--json') {
      if (!a.shard) throw new Error('--json needs --shard');
      a.shard.json = value();
    } else throw new Error(`unknown flag ${flag}`);
  }
  return a;
}

function loadEstimator(dir: string): DynamicsEstimatorModel {
  const base = resolve(ROOT, dir);
  const manifest: unknown = JSON.parse(readFileSync(resolve(base, 'manifest.json'), 'utf8'));
  const weights = new Uint8Array(readFileSync(resolve(base, 'weights.bin')));
  const bundle = decodeModelBundle(manifest, weights);
  if (!bundle.ok) throw new Error(bundle.error);
  const model = createDynamicsEstimator(bundle.value);
  if (!model.ok) throw new Error(model.error);
  return model.value;
}

function runShard(a: Args): Row[] {
  const estimator = a.conditions.includes('learned') ? loadEstimator(a.model) : undefined;
  const rows: Row[] = [];
  const shard = a.shard ?? { index: 0, count: 1 };
  for (let layout = a.layouts[0]; layout < a.layouts[1]; layout++) {
    if (layout % shard.count !== shard.index) continue;
    const seed = layoutSeed(a.split, layout);
    const room = generateRoom(seed);
    const built = buildLayout(room, mixSeed(seed, 11));
    const saved = a.maps.includes('premapped') ? premappedGrid(room, mixSeed(seed, 12)) : undefined;
    for (let robot = 0; robot < a.robots; robot++) {
      // Robot seeds start at 500 so evaluation robots differ from the generator's (100 + r) even on a shared layout.
      const robotSeed = mixSeed(seed, 500 + robot);
      const dynamics = a.ideal ? undefined : randomDynamicsForSeed(robotSeed, a.scale);
      for (const map of a.maps) {
        for (const condition of a.conditions) {
          const { decideMs, ...m } = runDrive({
            layout: built, simSeed: robotSeed, userSeed: mixSeed(robotSeed, 1), dynamics, noise: randomNoise(seed),
            assist: condition, map, savedGrid: saved, estimator, durationS: a.minutes * 60, margin: a.margin,
          });
          rows.push({ layout, robot, map, condition, m, decideMs: decideMs.filter((_, k) => k % 10 === 0) });
        }
      }
    }
  }
  return rows;
}

// ------------------------------------------------------------------ statistics
type Sum = { bumps: number; goals: number; minutes: number; moving: number; near5: number; near10: number;
  ratio: number; pushed: number; interventions: number; faster: number; released: number; head: number; headN: number; episodes: number };

function sum(rows: readonly Row[]): Sum {
  const s: Sum = { bumps: 0, goals: 0, minutes: 0, moving: 0, near5: 0, near10: 0, ratio: 0, pushed: 0, interventions: 0, faster: 0, released: 0, head: 0, headN: 0, episodes: 0 };
  for (const { m } of rows) {
    s.bumps += m.bumps; s.goals += m.goals; s.minutes += m.minutes; s.moving += m.movingTicks; s.near5 += m.near5;
    s.near10 += m.near10; s.ratio += m.speedRatioSum; s.pushed += m.pushedTicks; s.interventions += m.interventions;
    s.faster += m.fasterThanStick; s.released += m.movedReleased; s.head += m.headingErrSum; s.headN += m.headingErrTicks; s.episodes++;
  }
  return s;
}

/** Paired cluster bootstrap over layouts of sum(a.metric)/sum(b.metric); returns [estimate, lo, hi]. */
function ratioCi(rows: readonly Row[], map: MapKind, a: AssistKind, b: AssistKind, metric: 'bumps' | 'goals', seed = 1): [number, number, number] {
  const layouts = [...new Set(rows.map(r => r.layout))];
  const per = new Map<number, [number, number]>();
  for (const r of rows) {
    if (r.map !== map || (r.condition !== a && r.condition !== b)) continue;
    const e = per.get(r.layout) ?? [0, 0];
    e[r.condition === a ? 0 : 1] += r.m[metric];
    per.set(r.layout, e);
  }
  const est = (pick: (k: number) => number) => {
    let na = 0, nb = 0;
    for (let k = 0; k < layouts.length; k++) {
      const [x, y] = per.get(layouts[pick(k)]!) ?? [0, 0];
      na += x; nb += y;
    }
    return nb === 0 ? (na === 0 ? 1 : Infinity) : na / nb;
  };
  const point = est(k => k);
  const rng = createRng(seed);
  const boots: number[] = [];
  for (let s = 0; s < 2000; s++) boots.push(est(() => Math.floor(rng() * layouts.length)));
  boots.sort((x, y) => x - y);
  return [point, boots[49]!, boots[1949]!];
}

function percentile(values: number[], p: number): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

// ------------------------------------------------------------------ gate (doc 20 §5.1, fixed before the final run)
export const GATE = {
  map: 'premapped' as MapKind,
  /** No-harm check on the live (from scratch) map: assist / raw bumps ratio, point estimate. */
  liveMap: 'live' as MapKind, liveBumpRatioMax: 1.1,
  /** Nominal predictive vs raw joystick on a saved room: bumps/min ratio and the upper end of its 95% CI. */
  nominalBumpRatioMax: 0.6, nominalBumpRatioCiHighMax: 0.8,
  /** Learned vs nominal on a saved room: bumps ratio and CI upper end. */
  learnedBumpRatioMax: 0.9, learnedBumpRatioCiHighMax: 1.0,
  /** Goals/min of each assist vs raw, point estimate. */
  goalsRatioMin: 0.95,
  minEpisodesPerCondition: 300,
};

type GateResult = { pass: boolean; nominalPass: boolean; learnedPass: boolean; checks: Record<string, { value: number | string; need: string; pass: boolean }> };

function gate(rows: readonly Row[]): GateResult {
  const g = GATE;
  const nb = ratioCi(rows, g.map, 'nominal', 'raw', 'bumps');
  const ng = ratioCi(rows, g.map, 'nominal', 'raw', 'goals');
  const lb = ratioCi(rows, g.map, 'learned', 'nominal', 'bumps');
  const lg = ratioCi(rows, g.map, 'learned', 'raw', 'goals');
  const nl = ratioCi(rows, g.liveMap, 'nominal', 'raw', 'bumps');
  const ll = ratioCi(rows, g.liveMap, 'learned', 'raw', 'bumps');
  const all = sum(rows.filter(r => r.condition === 'nominal' || r.condition === 'learned'));
  const episodes = Math.min(...(['raw', 'nominal', 'learned'] as const).map(c => rows.filter(r => r.map === g.map && r.condition === c).length));
  const checks: GateResult['checks'] = {
    nominalBumps: { value: nb[0], need: `<= ${g.nominalBumpRatioMax}`, pass: nb[0] <= g.nominalBumpRatioMax },
    nominalBumpsCiHigh: { value: nb[2], need: `< ${g.nominalBumpRatioCiHighMax}`, pass: nb[2] < g.nominalBumpRatioCiHighMax },
    nominalGoals: { value: ng[0], need: `>= ${g.goalsRatioMin}`, pass: ng[0] >= g.goalsRatioMin },
    nominalLiveNoHarm: { value: nl[0], need: `<= ${g.liveBumpRatioMax}`, pass: nl[0] <= g.liveBumpRatioMax },
    learnedLiveNoHarm: { value: ll[0], need: `<= ${g.liveBumpRatioMax}`, pass: ll[0] <= g.liveBumpRatioMax },
    learnedVsNominalBumps: { value: lb[0], need: `<= ${g.learnedBumpRatioMax}`, pass: lb[0] <= g.learnedBumpRatioMax },
    learnedVsNominalCiHigh: { value: lb[2], need: `< ${g.learnedBumpRatioCiHighMax}`, pass: lb[2] < g.learnedBumpRatioCiHighMax },
    learnedGoals: { value: lg[0], need: `>= ${g.goalsRatioMin}`, pass: lg[0] >= g.goalsRatioMin },
    neverFaster: { value: all.faster, need: '0', pass: all.faster === 0 },
    neverMovesReleased: { value: all.released, need: '0', pass: all.released === 0 },
    episodes: { value: episodes, need: `>= ${g.minEpisodesPerCondition}`, pass: episodes >= g.minEpisodesPerCondition },
  };
  const ok = (keys: string[]) => keys.every(k => checks[k]!.pass);
  const common = ['neverFaster', 'neverMovesReleased', 'episodes'];
  const nominalPass = ok(['nominalBumps', 'nominalBumpsCiHigh', 'nominalGoals', 'nominalLiveNoHarm', ...common]);
  const learnedPass = nominalPass && ok(['learnedVsNominalBumps', 'learnedVsNominalCiHigh', 'learnedGoals', 'learnedLiveNoHarm']);
  return { pass: learnedPass, nominalPass, learnedPass, checks };
}

// ------------------------------------------------------------------ report
function report(a: Args, rows: readonly Row[], wallS: number): { md: string; json: Record<string, unknown> } {
  const lines = [
    `# Assisted driving evaluation`,
    '',
    `split ${a.split} layouts ${a.layouts.join(':')}, ${a.robots} robots/layout, ${a.minutes} min/episode, ` +
      `${a.ideal ? 'default (ideal) simulator' : `realistic dynamics, range scale ${a.scale}`}, wall ${wallS.toFixed(0)} s`,
    '',
    '| map | condition | episodes | bumps | bumps/min | ×raw [95% CI] | goals/min | ×raw [95% CI] | clearance <5 cm | <10 cm | speed ratio | interventions | heading err | faster / moved released |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  const table: Record<string, unknown>[] = [];
  for (const map of a.maps) {
    for (const condition of a.conditions) {
      const s = sum(rows.filter(r => r.map === map && r.condition === condition));
      const br = condition === 'raw' ? [1, 1, 1] : ratioCi(rows, map, condition, 'raw', 'bumps');
      const gr = condition === 'raw' ? [1, 1, 1] : ratioCi(rows, map, condition, 'raw', 'goals');
      const entry = {
        map, condition, episodes: s.episodes, bumps: s.bumps, bumpsPerMin: s.bumps / s.minutes, bumpsRatio: br,
        goalsPerMin: s.goals / s.minutes, goalsRatio: gr, near5: s.near5 / Math.max(1, s.moving), near10: s.near10 / Math.max(1, s.moving),
        speedRatio: s.ratio / Math.max(1, s.pushed), interventions: s.interventions / Math.max(1, s.pushed),
        headingErrDeg: s.head / Math.max(1, s.headN), fasterThanStick: s.faster, movedReleased: s.released,
      };
      table.push(entry);
      const f = (x: number, d = 2) => x.toFixed(d);
      lines.push(`| ${map} | ${condition} | ${s.episodes} | ${s.bumps} | ${f(entry.bumpsPerMin)} | ${f(br[0]!)} [${f(br[1]!)}, ${f(br[2]!)}] | ` +
        `${f(entry.goalsPerMin)} | ${f(gr[0]!)} [${f(gr[1]!)}, ${f(gr[2]!)}] | ${f(100 * entry.near5, 1)}% | ${f(100 * entry.near10, 1)}% | ` +
        `${f(entry.speedRatio)} | ${f(100 * entry.interventions, 1)}% | ${f(entry.headingErrDeg, 1)}° | ${s.faster} / ${s.released} |`);
    }
    if (a.conditions.includes('learned') && a.conditions.includes('nominal')) {
      const lb = ratioCi(rows, map, 'learned', 'nominal', 'bumps');
      lines.push('', `${map}: learned / nominal bumps ${lb[0].toFixed(2)} [${lb[1].toFixed(2)}, ${lb[2].toFixed(2)}]`, '');
    }
  }
  const decide = rows.filter(r => r.condition === 'learned' || r.condition === 'nominal').flatMap(r => r.decideMs);
  lines.push('', `Decision time (field + rollouts, nominal and learned, every 10th tick): p50 ${percentile(decide, 0.5).toFixed(3)} ms, p95 ${percentile(decide, 0.95).toFixed(3)} ms`);
  return { md: lines.join('\n') + '\n', json: { args: { ...a, shard: undefined }, wallS, table } };
}

// ------------------------------------------------------------------ main
const args = parseArgs(Bun.argv.slice(2));
if (args.shard) {
  writeFileSync(args.shard.json, JSON.stringify(runShard(args)));
} else {
  const t0 = performance.now();
  const out = resolve(ROOT, args.out);
  mkdirSync(out, { recursive: true });
  const parts = Array.from({ length: args.workers }, (_, k) => resolve(out, `shard-${k}.json`));
  const passthrough = Bun.argv.slice(2).filter((_, k, all) => !['--workers', '--write-gate', '--out'].includes(all[k]!) && !['--workers', '--out'].includes(all[k - 1]!));
  const procs = parts.map((json, k) => Bun.spawn(['bun', import.meta.path, ...passthrough, '--shard', `${k}/${args.workers}`, '--json', json], { stdout: 'inherit', stderr: 'inherit' }));
  const codes = await Promise.all(procs.map(p => p.exited));
  if (codes.some(c => c !== 0)) throw new Error(`a worker failed: ${codes.join(',')}`);
  const rows: Row[] = parts.flatMap(p => JSON.parse(readFileSync(p, 'utf8')) as Row[]);
  for (const p of parts) rmSync(p);
  const wallS = (performance.now() - t0) / 1000;
  const { md, json } = report(args, rows, wallS);
  let gateMd = '';
  if (!args.ideal && args.scale === 1 && args.maps.includes(GATE.map) && args.maps.includes(GATE.liveMap) && ['raw', 'nominal', 'learned'].every(c => args.conditions.includes(c as AssistKind))) {
    const g = gate(rows);
    json.gate = g;
    gateMd = `\n## Gate (doc 20 §5.1)\n\nnominal assist: **${g.nominalPass ? 'PASSED' : 'FAILED'}**, learned estimator: **${g.learnedPass ? 'PASSED' : 'FAILED'}**\n\n` +
      Object.entries(g.checks).map(([k, c]) => `- ${k}: ${typeof c.value === 'number' ? c.value.toFixed(3) : c.value} (need ${c.need}) ${c.pass ? 'ok' : 'FAIL'}`).join('\n') + '\n';
    if (args.writeGate) {
      const manifestPath = resolve(ROOT, args.model, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { metadata?: Record<string, unknown> };
      const metadata = manifest.metadata ?? {};
      metadata.gates = { ...(metadata.gates as object | undefined), sim: g.learnedPass ? 'passed' : 'failed', nominalSim: g.nominalPass ? 'passed' : 'failed' };
      metadata.simEvaluation = {
        split: args.split, layouts: args.layouts, robots: args.robots, minutes: args.minutes, map: GATE.map, gate: GATE,
        checks: Object.fromEntries(Object.entries(g.checks).map(([k, c]) => [k, { value: typeof c.value === 'number' ? Number(c.value.toFixed(4)) : c.value, pass: c.pass }])),
      };
      manifest.metadata = metadata;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      gateMd += `\nRecorded in ${args.model}/manifest.json (gates.sim = ${g.learnedPass ? 'passed' : 'failed'}).\n`;
    }
  }
  writeFileSync(resolve(out, 'report.md'), md + gateMd);
  writeFileSync(resolve(out, 'report.json'), JSON.stringify(json, null, 2) + '\n');
  console.log(md + gateMd);
}
