/**
 * Phase 9B simulator gate (doc 18 §4, re-planned for the live BaselineMapper by ADR-028).
 *
 *   bun tools/ml/rl/evaluate.ts [--policy tools/ml/artifacts/explore-policy] [--episodes 120] [--workers 4]
 *       [--seed 1] [--predicted auto|off|force] [--out tools/ml/runs/rl/eval/<name>] [--write-gate]
 *
 * Runs the same held-out test episodes (rooms.ts test split: layout seeds 2,000,000 + i, so every room
 * category appears; noise, battery and simulator seed from the episode seed) with classic Explore and with
 * the RL policy in deterministic argmax mode, in --workers parallel processes, and compares:
 * wall coverage per simulated minute (+15 %), true wall coverage per collision (+10 %; covered wall cells per
 * exploring hardware contact, summed over episodes), ATE (RMS true error of the mapper position over each
 * episode, mean over episodes; at most 5 % worse) and return-home success before battery exhaustion (≥ 95 %).
 * It also requires final wall coverage to be non-inferior (≥ 95 % of classic), so returning home early to
 * inflate coverage per minute cannot pass, and ≥ 100 episodes across ≥ 5 categories.
 * Writes report.json and report.md to --out. --write-gate records the result in the policy manifest's
 * metadata (gates.sim, simEvaluation); the weights and their SHA-256 do not change.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { argmax, type ExplorePolicyModel } from '../../../app/src/brain/ml';
import { EXPLORE_ACTIONS } from '../../../app/src/brain/behaviors';
import { layoutSeed, mixSeed } from '../common/rooms';
import { loadCompleter, loadRewardConfig, runEpisode, type EpisodeMetrics } from './env';
import { loadPolicy } from './worker';

const ROOT = resolve(import.meta.dir, '../../..');
const GATE = { coveragePerMinute: 1.15, coveragePerCollision: 1.10, ateMaxRatio: 1.05, returnHome: 0.95, coverageNonInferior: 0.95, minEpisodes: 100, minCategories: 5 };

type Args = { policy: string; episodes: number; workers: number; seed: number; predicted: 'auto' | 'off' | 'force';
  out: string; writeGate: boolean; shard?: { index: number; count: number; json: string } };
type Pair = { index: number; classic: EpisodeMetrics; rl: EpisodeMetrics };

function parseArgs(argv: string[]): Args {
  const args: Args = { policy: 'tools/ml/artifacts/explore-policy', episodes: 120, workers: 4, seed: 1, predicted: 'auto',
    out: 'tools/ml/runs/rl/eval/latest', writeGate: false };
  for (let k = 0; k < argv.length; k++) {
    const flag = argv[k];
    const value = () => {
      const next = argv[++k];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === '--policy') args.policy = value();
    else if (flag === '--episodes') args.episodes = Number(value());
    else if (flag === '--workers') args.workers = Number(value());
    else if (flag === '--seed') args.seed = Number(value());
    else if (flag === '--predicted') args.predicted = value() as Args['predicted'];
    else if (flag === '--out') args.out = value();
    else if (flag === '--write-gate') args.writeGate = true;
    else if (flag === '--shard') {
      const [index, count] = value().split('/').map(Number);
      args.shard = { index: index!, count: count!, json: '' };
    } else if (flag === '--json') {
      if (!args.shard) throw new Error('--json needs --shard');
      args.shard.json = value();
    } else throw new Error(`unknown flag ${flag}`);
  }
  if (!Number.isSafeInteger(args.episodes) || args.episodes <= 0) throw new Error('--episodes must be a positive integer');
  if (!Number.isSafeInteger(args.workers) || args.workers <= 0) throw new Error('--workers must be a positive integer');
  if (!['auto', 'off', 'force'].includes(args.predicted)) throw new Error('--predicted must be auto, off or force');
  return args;
}

function runShard(args: Args, index: number, count: number): Pair[] {
  const reward = loadRewardConfig();
  const policy: ExplorePolicyModel = loadPolicy(resolve(ROOT, args.policy));
  const completer = args.predicted === 'off' ? undefined : loadCompleter();
  const logits = new Float32Array(EXPLORE_ACTIONS.length);
  const pairs: Pair[] = [];
  for (let i = index; i < args.episodes; i += count) {
    const episode = { layoutSeed: layoutSeed('test', i), episodeSeed: mixSeed(args.seed, i), reward, completer,
      allowUntrainedCompleter: args.predicted === 'force' };
    const classic = runEpisode(episode).metrics;
    const rl = runEpisode({ ...episode, decide: observation => {
      policy.forward(observation, logits);
      return argmax(logits);
    } }).metrics;
    pairs.push({ index: i, classic, rl });
  }
  return pairs;
}

type Summary = {
  episodes: number;
  coveragePerMinute: number;
  coveragePerCollision: number;
  ate: number;
  returnHome: number;
  wallCoverage: number;
  exploreContacts: number;
  knownContacts: number;
  simMinutes: number;
  decisions: number;
  fallbackRate: number;
  actions: Record<string, number>;
};

function summarize(metrics: EpisodeMetrics[]): Summary {
  const n = metrics.length;
  const sum = (f: (m: EpisodeMetrics) => number) => metrics.reduce((total, m) => total + f(m), 0);
  const contacts = sum(m => m.exploreContacts);
  const decisions = sum(m => m.decisions);
  const actions: Record<string, number> = {};
  EXPLORE_ACTIONS.forEach((name, k) => { actions[name] = sum(m => m.actionCounts[k] ?? 0); });
  return {
    episodes: n,
    coveragePerMinute: sum(m => m.wallCoveragePerMinute) / n,
    coveragePerCollision: contacts ? sum(m => m.wallCovered) / contacts : 0,
    ate: sum(m => m.ate) / n,
    returnHome: sum(m => Number(m.returnedHome)) / n,
    wallCoverage: sum(m => m.wallCoverage) / n,
    exploreContacts: contacts / n,
    knownContacts: sum(m => m.knownContacts) / n,
    simMinutes: sum(m => m.durationMs) / 60_000 / n,
    decisions: decisions / n,
    fallbackRate: decisions ? sum(m => m.fallbacks) / decisions : 0,
    actions,
  };
}

function gate(classic: Summary, rl: Summary, categories: number) {
  const ratio = (a: number, b: number) => b > 0 ? a / b : a > 0 ? Infinity : 1;
  const checks = {
    coveragePerMinute: { ratio: ratio(rl.coveragePerMinute, classic.coveragePerMinute), need: `>= ${GATE.coveragePerMinute}` },
    coveragePerCollision: { ratio: ratio(rl.coveragePerCollision, classic.coveragePerCollision), need: `>= ${GATE.coveragePerCollision}` },
    ate: { ratio: ratio(rl.ate, classic.ate), need: `<= ${GATE.ateMaxRatio}` },
    returnHome: { value: rl.returnHome, need: `>= ${GATE.returnHome}` },
    coverageNonInferior: { ratio: ratio(rl.wallCoverage, classic.wallCoverage), need: `>= ${GATE.coverageNonInferior}` },
    sample: { episodes: rl.episodes, categories, need: `>= ${GATE.minEpisodes} episodes, >= ${GATE.minCategories} categories` },
  };
  const passed = {
    coveragePerMinute: checks.coveragePerMinute.ratio >= GATE.coveragePerMinute,
    coveragePerCollision: checks.coveragePerCollision.ratio >= GATE.coveragePerCollision,
    ate: checks.ate.ratio <= GATE.ateMaxRatio,
    returnHome: rl.returnHome >= GATE.returnHome,
    coverageNonInferior: checks.coverageNonInferior.ratio >= GATE.coverageNonInferior,
    sample: rl.episodes >= GATE.minEpisodes && categories >= GATE.minCategories,
  };
  return { checks, passed, result: Object.values(passed).every(Boolean) ? 'passed' as const : 'failed' as const };
}

function markdown(report: ReturnType<typeof buildReport>): string {
  const { classic, rl, gate: g, perCategory } = report;
  const f = (x: number, d = 3) => Number.isFinite(x) ? x.toFixed(d) : String(x);
  const rows = [
    ['Wall coverage per sim minute', f(classic.coveragePerMinute, 4), f(rl.coveragePerMinute, 4), `${f(g.checks.coveragePerMinute.ratio)} (${g.checks.coveragePerMinute.need})`, g.passed.coveragePerMinute],
    ['Wall cells per exploring contact', f(classic.coveragePerCollision), f(rl.coveragePerCollision), `${f(g.checks.coveragePerCollision.ratio)} (${g.checks.coveragePerCollision.need})`, g.passed.coveragePerCollision],
    ['ATE (m)', f(classic.ate), f(rl.ate), `${f(g.checks.ate.ratio)} (${g.checks.ate.need})`, g.passed.ate],
    ['Return home', f(classic.returnHome), f(rl.returnHome), `${f(rl.returnHome)} (${g.checks.returnHome.need})`, g.passed.returnHome],
    ['Final wall coverage', f(classic.wallCoverage), f(rl.wallCoverage), `${f(g.checks.coverageNonInferior.ratio)} (${g.checks.coverageNonInferior.need})`, g.passed.coverageNonInferior],
  ];
  return [
    `# Phase 9B simulator gate: ${g.result.toUpperCase()}`,
    '',
    `Policy ${report.policy.modelVersion} (sha256 ${report.policy.sha256}), ${rl.episodes} paired test episodes ` +
      `across ${report.categories} categories, seed ${report.seed}, predicted layer: ${report.predicted}, mapper: BaselineMapper.`,
    '',
    '| Metric | Classic | RL (argmax) | Ratio / value | Pass |',
    '|---|---|---|---|---|',
    ...rows.map(([name, a, b, r, p]) => `| ${String(name)} | ${String(a)} | ${String(b)} | ${String(r)} | ${p ? 'yes' : 'no'} |`),
    '',
    `Mean simulated minutes: classic ${f(classic.simMinutes, 2)}, RL ${f(rl.simMinutes, 2)}. Exploring contacts per episode: ` +
      `classic ${f(classic.exploreContacts, 1)}, RL ${f(rl.exploreContacts, 1)} (known: ${f(classic.knownContacts, 1)} / ${f(rl.knownContacts, 1)}).`,
    `RL decisions per episode ${f(rl.decisions, 1)}, fallback rate ${f(rl.fallbackRate)}. Actions: ` +
      Object.entries(rl.actions).map(([name, n]) => `${name} ${n}`).join(', ') + '.',
    '',
    '| Category | Episodes | Coverage/min classic | Coverage/min RL | Home classic | Home RL |',
    '|---|---|---|---|---|---|',
    ...Object.entries(perCategory).map(([name, c]) =>
      `| ${name} | ${c.classic.episodes} | ${f(c.classic.coveragePerMinute, 4)} | ${f(c.rl.coveragePerMinute, 4)} | ${f(c.classic.returnHome, 2)} | ${f(c.rl.returnHome, 2)} |`),
    '',
  ].join('\n');
}

function buildReport(args: Args, pairs: Pair[], wallSeconds: number) {
  const manifest = JSON.parse(readFileSync(resolve(ROOT, args.policy, 'manifest.json'), 'utf8')) as
    { modelVersion: string; weights: { sha256: string } };
  const classic = summarize(pairs.map(p => p.classic));
  const rl = summarize(pairs.map(p => p.rl));
  const categories = [...new Set(pairs.map(p => p.rl.category))];
  const perCategory: Record<string, { classic: Summary; rl: Summary }> = {};
  for (const category of categories) {
    const subset = pairs.filter(p => p.rl.category === category);
    perCategory[category] = { classic: summarize(subset.map(p => p.classic)), rl: summarize(subset.map(p => p.rl)) };
  }
  return {
    format: 'bb8-rl-sim-gate', version: 1, policy: { dir: args.policy, modelVersion: manifest.modelVersion, sha256: manifest.weights.sha256 },
    seed: args.seed, predicted: pairs[0]?.rl.predicted ?? 'none', mapCompleterSha256: loadCompleter()?.meta.sha256 ?? null,
    mapper: 'BaselineMapper', split: 'test',
    categories: categories.length, gate: gate(classic, rl, categories.length), classic, rl, perCategory, wallSeconds,
    episodes: pairs.map(({ index, classic: c, rl: r }) => ({ index, classic: c, rl: r })),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.shard) {
    writeFileSync(args.shard.json, JSON.stringify(runShard(args, args.shard.index, args.shard.count)));
    return;
  }
  const started = performance.now();
  const outDir = resolve(ROOT, args.out);
  mkdirSync(outDir, { recursive: true });
  const workers = Math.min(args.workers, args.episodes);
  const passthrough = ['--policy', args.policy, '--episodes', String(args.episodes), '--seed', String(args.seed), '--predicted', args.predicted];
  const shards = Array.from({ length: workers }, (_, k) => resolve(outDir, `shard-${k}.json`));
  const procs = shards.map((json, k) => Bun.spawn(['bun', resolve(import.meta.dir, 'evaluate.ts'), ...passthrough, '--shard', `${k}/${workers}`, '--json', json],
    { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' }));
  const codes = await Promise.all(procs.map(proc => proc.exited));
  if (codes.some(code => code !== 0)) throw new Error(`evaluation shard failed (exit codes ${codes.join(', ')})`);
  const pairs = shards.flatMap(json => JSON.parse(readFileSync(json, 'utf8')) as Pair[]).sort((a, b) => a.index - b.index);
  const report = buildReport(args, pairs, (performance.now() - started) / 1000);
  writeFileSync(resolve(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(resolve(outDir, 'report.md'), markdown(report));
  for (const json of shards) rmSync(json, { force: true });
  console.log(markdown(report));
  console.log(`Wrote ${outDir}/report.{json,md} in ${report.wallSeconds.toFixed(1)} s.`);
  if (args.writeGate && !report.gate.passed.sample) {
    console.log('Not recording the gate: fewer than 100 episodes or 5 categories.');
  } else if (args.writeGate && (report.predicted !== 'model' || !report.mapCompleterSha256)) {
    // The app runs RL with the bundled trained completer; a gate measured without it says nothing about that.
    console.log(`Not recording the gate: episodes ran with predicted '${report.predicted}', not the trained map completer.`);
  } else if (args.writeGate) {
    const path = resolve(ROOT, args.policy, 'manifest.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as { metadata?: Record<string, unknown> };
    const gates = (manifest.metadata?.gates ?? { real: 'pending' }) as Record<string, unknown>;
    manifest.metadata = {
      ...manifest.metadata,
      gates: { ...gates, sim: report.gate.result },
      simEvaluation: { episodes: report.rl.episodes, categories: report.categories, seed: args.seed, predicted: report.predicted,
        mapCompleterSha256: report.mapCompleterSha256,
        checks: report.gate.checks, classic: { coveragePerMinute: report.classic.coveragePerMinute, coveragePerCollision: report.classic.coveragePerCollision,
          ate: report.classic.ate, returnHome: report.classic.returnHome, wallCoverage: report.classic.wallCoverage },
        rl: { coveragePerMinute: report.rl.coveragePerMinute, coveragePerCollision: report.rl.coveragePerCollision,
          ate: report.rl.ate, returnHome: report.rl.returnHome, wallCoverage: report.rl.wallCoverage } },
    };
    writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Recorded gates.sim = ${report.gate.result} in ${args.policy}/manifest.json (run bun tools/ml/bundle.ts).`);
  }
}

await main();
