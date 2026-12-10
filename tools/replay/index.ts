import { mkdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MAP_PARAMS } from '../../app/src/brain/map/params';
import type { TruthData } from '../../app/src/sim/types';
import { computeMetrics } from './metrics';
import { mapPng } from './png';
import { parseSession, replay, snapshotJson } from './run';

export async function checkSnapshot(sessionPath: string, snapshot: string): Promise<void> {
  const path = join('recordings', 'snapshots', basename(sessionPath, '.ndjson') + '.json');
  const file = Bun.file(path);
  if (!await file.exists()) throw new Error(`Missing approved snapshot: ${path}`);
  if (await file.text() !== snapshot) throw new Error(`Snapshot mismatch: ${path}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true,
    options: {
      'from-rx': { type: 'boolean' }, seed: { type: 'string' }, params: { type: 'string' },
      mapper: { type: 'string', default: 'slam' },
      out: { type: 'string', default: 'out/replay' }, metrics: { type: 'boolean' }, truth: { type: 'string' },
      'snapshot-check': { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('bun run replay -- session.ndjson [--mapper slam|baseline] [--from-rx] [--seed N] [--params path] [--out dir] [--metrics] [--truth path] [--snapshot-check]');
    return;
  }
  const [input] = positionals;
  if (!input || positionals.length !== 1) throw new Error('Expected one .ndjson session');
  const seed = values.seed === undefined ? undefined : Number(values.seed);
  if (seed !== undefined && !Number.isSafeInteger(seed)) throw new Error('Expected an integer seed');
  const mapper = values.mapper;
  if (mapper !== 'slam' && mapper !== 'baseline') throw new Error('Expected --mapper slam or baseline');
  const params: unknown = values.params ? await Bun.file(values.params).json() : undefined;
  const lines = parseSession(await Bun.file(input).text());
  const options = { seed, fromRx: values['from-rx'] };
  const result = replay(lines, { ...options, mapper, params });
  const truthFile = Bun.file(values.truth ?? join(dirname(input), 'truth.json'));
  const truth = await truthFile.exists() ? await truthFile.json() as TruthData : undefined;
  if ((!truth && values.truth) || (!truth && values.metrics)) throw new Error('No truth.json found for metrics');
  if (truth && truth.version !== 1) throw new Error('Expected truth.json v1');
  const snapshot = snapshotJson(result.snapshot);
  if (values['snapshot-check']) await checkSnapshot(input, snapshot);

  let metrics;
  if (truth) {
    const otherMapper = mapper === 'slam' ? 'baseline' : 'slam';
    // The selected mapper already validated the overrides. Only shared overrides apply to the baseline.
    const otherParams = otherMapper === 'baseline' && params !== undefined
      ? Object.fromEntries(Object.entries(params as object).filter(([key]) => Object.hasOwn(MAP_PARAMS, key)))
      : params;
    const other = replay(lines, { ...options, mapper: otherMapper, params: otherParams, emitFrames: false });
    const baseline = mapper === 'baseline' ? result : other;
    const slam = mapper === 'slam' ? result : other;
    metrics = {
      baseline: computeMetrics(baseline.snapshot, baseline.trajectory, truth),
      slam: computeMetrics(slam.snapshot, slam.trajectory, truth, slam.meanTrajectory),
    };
  }

  const out = resolve(values.out!);
  const msPerTick = result.tickCount ? (result.elapsedMs / result.tickCount).toFixed(3) : 'n/a';
  const summary = [
    '# Replay summary', '', `- Mapper: ${result.mapper}`, `- Duration: ${result.durationMs} ms`,
    `- Collisions: ${result.collisionCount}`, `- RX decode errors: ${result.rxErrors}`,
    `- Resamples: ${result.resampleCount}`, `- Max spread: ${result.maxSpreadPosM?.toFixed(3) ?? 'n/a'}${result.maxSpreadPosM === null ? '' : ' m'}`,
    `- Lost count: ${result.lostCount}`, `- Mapper CPU time: ${result.elapsedMs.toFixed(3)} ms (${msPerTick} ms/tick, ${result.tickCount} ticks)`,
    '', '## Mapper events', '',
    ...result.frames.flatMap(line => line.k === 'frame' ? line.events.map(event => `- ${event.t} ms: ${event.kind}`) : []),
    '',
  ].join('\n');
  await mkdir(out, { recursive: true });
  await Promise.all([
    Bun.write(join(out, 'map.png'), mapPng(result.snapshot)),
    Bun.write(join(out, 'snapshot.json'), snapshot),
    Bun.write(join(out, 'trajectory.csv'), 't_ms,x_m,y_m,theta_rad\n' +
      result.trajectory.map(({ t, x, y, theta }) => `${t},${x},${y},${theta}\n`).join('')),
    Bun.write(join(out, 'summary.md'), summary),
    Bun.write(join(out, 'frames.ndjson'), result.frames.map(frame => JSON.stringify(frame)).join('\n') + '\n'),
    ...(metrics ? [Bun.write(join(out, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n')] : []),
  ]);
  console.log(`Replayed ${result.durationMs} ms, ${result.collisionCount} collisions, ${result.rxErrors} RX decode errors: ${out}`);
}

if (import.meta.main) main().catch((error: unknown) => { console.error(String(error)); process.exitCode = 1; });
