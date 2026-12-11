/**
 * Doc 21 simulator gate: "Better localization & return home" (WallLineCorrector + persistent ReturnHome).
 *
 *   bun tools/ml/home/evaluate.ts [--episodes 120] [--workers 2] [--seed 1] [--explore classic,rl]
 *       [--noise 0,5,10,15] [--dynamics] [--out tools/ml/runs/home/<name>]
 *
 * Runs the 9B gate's held-out test episodes (layoutSeed('test', i), episode seed mixSeed(seed, i), the same
 * noise, battery and simulator seeds as tools/ml/rl/evaluate.ts) through tools/ml/rl/env.ts, with the feature
 * off (classic) and on, for each explorer (classic Explore and the shipped 9B RL policy, argmax, with the
 * trained map completer) and each impact-direction noise level (deg; 360 = random directions). --dynamics
 * adds agent D's randomized realistic dynamics (doc 20, randomDynamicsForSeed(episode seed)) to every condition.
 * Reports return-home and really-home (<= 15 cm true) rates with Wilson 95 % intervals, true final distance
 * from home, ATE, time home, wall coverage and contacts, and the doc 21 gate verdict.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXPLORE_ACTIONS } from '../../../app/src/brain/behaviors';
import { argmax } from '../../../app/src/brain/ml';
import { layoutSeed, mixSeed, randomDynamicsForSeed } from '../common/rooms';
import { loadCompleter, loadRewardConfig, runEpisode, type EpisodeMetrics, type EpisodeOptions } from '../rl/env';
import { loadPolicy } from '../rl/worker';

const ROOT = resolve(import.meta.dir, '../../..');
const POLICY_DIR = 'tools/ml/artifacts/explore-policy';
const REALLY_HOME_M = 0.15;
/** Doc 21 §6, fixed before the final run. */
export const HOME_GATE = {
  returnHome: 0.95, reallyHome: 0.85, ateMaxRatio: 1.0, coverageNonInferior: 0.95, contactsMaxRatio: 1.1,
  minEpisodes: 120,
} as const;

type Explore = 'classic' | 'rl';
type Variant = { explore: Explore; noiseDeg: number; dynamics: boolean; localization: boolean };
type Row = { index: number; variant: string; metrics: EpisodeMetrics };
type Args = {
  episodes: number; workers: number; seed: number; explore: Explore[]; noise: number[]; dynamics: boolean; out: string;
  shard?: { index: number; count: number; json: string };
};

function parseArgs(argv: string[]): Args {
  const args: Args = { episodes: 120, workers: 2, seed: 1, explore: ['classic'], noise: [0], dynamics: false, out: 'tools/ml/runs/home/latest' };
  for (let k = 0; k < argv.length; k++) {
    const flag = argv[k];
    const value = () => {
      const next = argv[++k];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === '--episodes') args.episodes = Number(value());
    else if (flag === '--workers') args.workers = Number(value());
    else if (flag === '--seed') args.seed = Number(value());
    else if (flag === '--explore') args.explore = value().split(',') as Explore[];
    else if (flag === '--noise') args.noise = value().split(',').map(Number);
    else if (flag === '--dynamics') args.dynamics = true;
    else if (flag === '--out') args.out = value();
    else if (flag === '--shard') {
      const [index, count] = value().split('/').map(Number);
      args.shard = { index: index!, count: count!, json: '' };
    } else if (flag === '--json') {
      if (!args.shard) throw new Error('--json needs --shard');
      args.shard.json = value();
    } else throw new Error(`unknown flag ${flag}`);
  }
  if (!Number.isSafeInteger(args.episodes) || args.episodes <= 0) throw new Error('--episodes must be a positive integer');
  if (!args.explore.every(e => e === 'classic' || e === 'rl')) throw new Error('--explore takes classic and/or rl');
  if (!args.noise.every(n => Number.isFinite(n) && n >= 0)) throw new Error('--noise takes degrees >= 0');
  return args;
}

function variants(args: Args): Variant[] {
  const out: Variant[] = [];
  for (const explore of args.explore) {
    for (const noiseDeg of args.noise) {
      for (const localization of [false, true]) out.push({ explore, noiseDeg, dynamics: args.dynamics, localization });
    }
  }
  return out;
}

const variantName = (v: Variant) => `${v.explore}/noise${v.noiseDeg}${v.dynamics ? '/dyn' : ''}/${v.localization ? 'on' : 'off'}`;


async function runShard(args: Args, index: number, count: number): Promise<Row[]> {
  const reward = loadRewardConfig();
  const needRl = args.explore.includes('rl');
  const policy = needRl ? loadPolicy(resolve(ROOT, POLICY_DIR)) : undefined;
  const completer = needRl ? loadCompleter() : undefined;
  const logits = new Float32Array(EXPLORE_ACTIONS.length);
  const rows: Row[] = [];
  for (let i = index; i < args.episodes; i += count) {
    const episodeSeed = mixSeed(args.seed, i);
    const dynamics = args.dynamics ? randomDynamicsForSeed(episodeSeed) : undefined;
    for (const v of variants(args)) {
      const options: EpisodeOptions = {
        layoutSeed: layoutSeed('test', i), episodeSeed, reward, localization: v.localization,
        ...(v.noiseDeg > 0 && { noise: { impactDirectionNoiseDeg: v.noiseDeg } }),
        ...(dynamics && { dynamics }),
        ...(v.explore === 'rl' && {
          completer,
          decide: (observation: Float32Array) => {
            policy!.forward(observation, logits);
            return argmax(logits);
          },
        }),
      };
      rows.push({ index: i, variant: variantName(v), metrics: runEpisode(options).metrics });
    }
  }
  return rows;
}

/** Wilson score interval, 95 %. */
function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 1];
  const z = 1.959964;
  const p = k / n;
  const d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d;
  const h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const median = (a: number[]) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const mean = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN;

function summarize(ms: EpisodeMetrics[]) {
  const n = ms.length;
  const home = ms.filter(m => m.returnedHome);
  const really = home.filter(m => m.trueHomeError! <= REALLY_HOME_M);
  const finalDist = ms.map(m => m.returnedHome ? m.trueHomeError! : m.finalTrueDistance);
  const timeHome = home.filter(m => m.returnStartMs !== undefined).map(m => (m.durationMs - m.returnStartMs!) / 1000);
  const loc = ms.map(m => m.localization).filter(l => l !== undefined);
  const simMinutes = ms.reduce((s, m) => s + m.durationMs, 0) / 60_000;
  const ends: Record<string, number> = {};
  for (const m of ms) ends[m.endReason] = (ends[m.endReason] ?? 0) + 1;
  return {
    episodes: n,
    returnHome: home.length / n, returnHomeCi: wilson(home.length, n),
    reallyHome: really.length / n, reallyHomeCi: wilson(really.length, n),
    homeErrorMedian: median(home.map(m => m.trueHomeError!)),
    finalDistMean: mean(finalDist), finalDistMedian: median(finalDist),
    ateRms: Math.sqrt(mean(ms.map(m => m.ate * m.ate))), ateMean: mean(ms.map(m => m.ate)), ateMedian: median(ms.map(m => m.ate)),
    timeHomeMedianS: median(timeHome), timeHomeMeanS: mean(timeHome),
    wallCoverage: mean(ms.map(m => m.wallCoverage)), coveragePerMinute: mean(ms.map(m => m.wallCoveragePerMinute)),
    exploreContacts: mean(ms.map(m => m.exploreContacts)), dockingContacts: mean(ms.map(m => m.dockingContacts)),
    simMinutes: simMinutes / n, ends,
    ...(loc.length > 0 && { localization: {
      activeAtEnd: loc.filter(l => l.active).length / loc.length,
      biasErrorMedian: median(loc.map(l => Math.abs(l.fittedBias - l.trueBias))),
      inlierFractionMedian: median(loc.map(l => l.inlierFraction ?? 0)),
      reanchorsMean: mean(loc.map(l => l.reanchors)), contactsMean: mean(loc.map(l => l.contacts)),
      refitsMean: mean(loc.map(l => l.refits)), historyBinsMax: Math.max(...loc.map(l => l.historyBins)),
      cpuMsPerSimMinute: loc.reduce((s, l) => s + l.cpuMs, 0) / simMinutes, maxStepMs: Math.max(...loc.map(l => l.maxStepMs)),
    } }),
  };
}
type Summary = ReturnType<typeof summarize>;

function gate(results: Record<string, Summary>, args: Args) {
  const at = (noise: number, on: boolean) => results[variantName({ explore: 'classic', noiseDeg: noise, dynamics: args.dynamics, localization: on })];
  const off0 = at(0, false);
  const on0 = at(0, true);
  const off15 = at(15, false);
  const on15 = at(15, true);
  if (!off0 || !on0) return { result: 'not-evaluated' as const, reason: 'needs classic Explore at noise 0', checks: {} };
  const checks = {
    returnHome: { value: on0.returnHome, need: `>= ${HOME_GATE.returnHome}`, pass: on0.returnHome >= HOME_GATE.returnHome },
    reallyHome: { value: on0.reallyHome, need: `>= ${HOME_GATE.reallyHome}`, pass: on0.reallyHome >= HOME_GATE.reallyHome },
    ate: { value: on0.ateRms / off0.ateRms, need: `ATE RMS ratio <= ${HOME_GATE.ateMaxRatio}`, pass: on0.ateRms <= off0.ateRms * HOME_GATE.ateMaxRatio },
    coverage: { value: on0.wallCoverage / off0.wallCoverage, need: `>= ${HOME_GATE.coverageNonInferior}`, pass: on0.wallCoverage >= off0.wallCoverage * HOME_GATE.coverageNonInferior },
    contacts: { value: on0.exploreContacts / off0.exploreContacts, need: `<= ${HOME_GATE.contactsMaxRatio}`, pass: on0.exploreContacts <= off0.exploreContacts * HOME_GATE.contactsMaxRatio },
    noise15: off15 && on15
      ? { value: [on15.reallyHome, off15.reallyHome, on15.returnHome, off15.returnHome], need: 'really home and return home on >= off at 15 deg',
        pass: on15.reallyHome >= off15.reallyHome && on15.returnHome >= off15.returnHome }
      : { value: null, need: 'run with --noise including 15', pass: false },
    sample: { value: on0.episodes, need: `>= ${HOME_GATE.minEpisodes} episodes`, pass: on0.episodes >= HOME_GATE.minEpisodes },
  };
  return { result: Object.values(checks).every(c => c.pass) ? 'passed' as const : 'failed' as const, reason: '', checks };
}

function markdown(report: ReturnType<typeof buildReport>): string {
  const f = (x: number, d = 3) => Number.isFinite(x) ? x.toFixed(d) : String(x);
  const pct = (x: number) => `${(100 * x).toFixed(1)} %`;
  const ci = (c: [number, number]) => `[${(100 * c[0]).toFixed(0)}, ${(100 * c[1]).toFixed(0)}]`;
  const lines = [
    `# Doc 21 home gate (${report.gate.result})`,
    '',
    `${report.episodes} test episodes per condition, seed ${report.seed}, wall ${f(report.wallSeconds, 0)} s, ${report.workers} workers.`,
    '',
    '| Condition | Return home [95 % CI] | Really home <= 15 cm [CI] | Final dist mean / median (m) | ATE RMS / median (m) | Time home median (s) | Wall cov | Cov/min | Contacts | Ends |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...Object.entries(report.results).map(([name, s]) =>
      `| ${name} | ${pct(s.returnHome)} ${ci(s.returnHomeCi)} | ${pct(s.reallyHome)} ${ci(s.reallyHomeCi)} | ${f(s.finalDistMean)} / ${f(s.finalDistMedian)} | ` +
      `${f(s.ateRms)} / ${f(s.ateMedian)} | ${f(s.timeHomeMedianS, 1)} | ${f(s.wallCoverage)} | ${f(s.coveragePerMinute, 4)} | ` +
      `${f(s.exploreContacts, 1)} | ${Object.entries(s.ends).map(([k, v]) => `${k} ${v}`).join(', ')} |`),
    '',
    '| Condition (on) | Active at end | Bias error median | Inliers median | Re-anchors | Contacts | CPU ms / sim min | Max step ms | History bins max |',
    '|---|---|---|---|---|---|---|---|---|',
    ...Object.entries(report.results).filter(([, s]) => s.localization).map(([name, s]) => {
      const l = s.localization!;
      return `| ${name} | ${pct(l.activeAtEnd)} | ${l.biasErrorMedian.toExponential(2)} | ${f(l.inlierFractionMedian, 2)} | ${f(l.reanchorsMean, 1)} | ` +
        `${f(l.contactsMean, 1)} | ${f(l.cpuMsPerSimMinute, 1)} | ${f(l.maxStepMs, 1)} | ${l.historyBinsMax} |`;
    }),
    '',
    `Gate: ${report.gate.result}`,
    ...(report.gate.reason ? [`- ${report.gate.reason}`]
      : Object.entries(report.gate.checks).map(([k, c]) => `- ${k}: ${JSON.stringify(c.value)} (${c.need}) ${c.pass ? 'PASS' : 'FAIL'}`)),
    '',
  ];
  return lines.join('\n');
}

function buildReport(args: Args, rows: Row[], wallSeconds: number) {
  const results: Record<string, Summary> = {};
  for (const v of variants(args)) {
    const name = variantName(v);
    results[name] = summarize(rows.filter(r => r.variant === name).map(r => r.metrics));
  }
  return {
    format: 'bb8-home-gate', version: 1, seed: args.seed, episodes: args.episodes, workers: args.workers, split: 'test',
    gateThresholds: HOME_GATE, gate: gate(results, args), results, wallSeconds,
    episodesDetail: rows.map(({ index, variant, metrics: m }) => ({
      index, variant, category: m.category, end: m.endReason, homeErr: m.trueHomeError ?? null, finalDist: m.finalTrueDistance,
      ate: m.ate, wallCoverage: m.wallCoverage, contacts: m.exploreContacts, localization: m.localization ?? null,
    })),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.shard) {
    writeFileSync(args.shard.json, JSON.stringify(await runShard(args, args.shard.index, args.shard.count)));
    return;
  }
  const started = performance.now();
  const outDir = resolve(ROOT, args.out);
  mkdirSync(outDir, { recursive: true });
  const workers = Math.min(args.workers, args.episodes);
  const passthrough = ['--episodes', String(args.episodes), '--seed', String(args.seed), '--explore', args.explore.join(','),
    '--noise', args.noise.join(','), ...(args.dynamics ? ['--dynamics'] : [])];
  const shards = Array.from({ length: workers }, (_, k) => resolve(outDir, `shard-${k}.json`));
  const procs = shards.map((json, k) => Bun.spawn(['bun', resolve(import.meta.dir, 'evaluate.ts'), ...passthrough, '--shard', `${k}/${workers}`, '--json', json],
    { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' }));
  const codes = await Promise.all(procs.map(proc => proc.exited));
  if (codes.some(code => code !== 0)) throw new Error(`evaluation shard failed (exit codes ${codes.join(', ')})`);
  const rows = shards.flatMap(json => JSON.parse(readFileSync(json, 'utf8')) as Row[]).sort((a, b) => a.index - b.index);
  const report = buildReport(args, rows, (performance.now() - started) / 1000);
  writeFileSync(resolve(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(resolve(outDir, 'report.md'), markdown(report));
  for (const json of shards) rmSync(json, { force: true });
  console.log(markdown(report));
  console.log(`Wrote ${outDir}/report.{json,md} in ${report.wallSeconds.toFixed(1)} s.`);
}

await main();
