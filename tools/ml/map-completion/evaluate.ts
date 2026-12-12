/**
 * Phase 9A evaluation (doc 18 §3, ADR-028): the TypeScript map completer against the straight
 * wall-segment extrapolator and no prediction, over scored unknown cells of held-out layouts.
 *
 *   # validation: choose the decision threshold and the extrapolator parameters, then freeze them
 *   bun tools/ml/map-completion/evaluate.ts --split val --artifact tools/ml/artifacts/map-completer \
 *     --select-threshold --data tools/ml/data/map-completion --out tools/ml/reports/map-completion-val.json
 *   # held-out test: frozen threshold (manifest metadata.decisionThreshold or --threshold) and
 *   # frozen extrapolator parameters (tools/ml/map-completion/extrapolator-params.json); sim gate
 *   bun tools/ml/map-completion/evaluate.ts --split test --artifact tools/ml/artifacts/map-completer \
 *     --data tools/ml/data/map-completion --out tools/ml/reports/map-completion-test.json
 *
 * Without --data, samples are generated on the fly for --layouts (default 0:300) with the same
 * deterministic procedure as generate.ts (single process; prefer generate.ts --workers + --data).
 * Writes the JSON report and a short Markdown summary next to it (same name, .md).
 */
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createMapCompleter, decodeModelBundle, type MapCompleterModel } from '../../../app/src/brain/ml';
import { extractMapV2Channel } from '../../../app/src/brain/ml/phase10Index';
import { offlineMap } from '../phase10/models';
import { createRng } from '../../../app/src/shared/rng';
import { ROOM_CATEGORIES, isSplit, layoutSeed, type RoomCategory, type Split } from '../common/rooms';
import { extrapolateWalls, extrapolatorGrid, isExtrapolatorParams, type ExtrapolatorParams } from './extrapolate';
import type { ShardHeader } from './generate';
import { CELLS, CROP, INPUT_FLOATS, SAMPLER, layoutSamples } from './samples';

const BINS = 1000;
const BOOTSTRAP = 1000;
const BOOTSTRAP_SEED = 9_009;
const MIN_PREDICTED = 100; // cells; below this a threshold's precision is not trusted
const GATE = { minLayouts: 100, minPrecision: 0.90, maxFpr: 0.05, minRecallGain: 0.10 } as const;
const PARAMS_FILE = resolve(import.meta.dir, 'extrapolator-params.json');
/**
 * Doc 18 §3 compares recall "at that precision": the gate baseline is the frozen extrapolator only when
 * it reached GATE.minPrecision on validation; otherwise it has no operating point there and its recall
 * at that precision is 0. The raw difference to the frozen (best-F1) extrapolator is reported as well.
 */
let extrapolatorQualified = true;

/**
 * One-cell tolerance (ADR-028), the same tolerance the wall-coverage gate uses: the baseline mapper
 * marks a contact about one cell off the true surface, so exact-cell scoring punishes a prediction
 * that lands on the wall's neighbour. A predicted cell is a true positive when a truth solid lies
 * within one cell (Chebyshev) and a false positive otherwise; a truth-solid scored cell is recalled
 * when a scored cell within one cell is predicted. FPR is over scored cells with no solid within one
 * cell. tp/fp/tn count predicted cells; hit/miss count truth-solid cells.
 */
type Counts = { tp: number; fp: number; tn: number; hit: number; miss: number };
type LayoutAcc = {
  seed: number; category: RoomCategory; samples: number;
  /** Scored cells by own model-probability bin: with a truth solid within one cell, or without. */
  near: Int32Array; far: Int32Array;
  /** Scored truth-solid cells by the bin of the highest scored probability within one cell. */
  solidHit: Int32Array;
  /** One Counts per extrapolator configuration under evaluation. */
  extrapolator: Counts[];
};
type Metric = { precision: number | null; recall: number | null; fpr: number | null; f1: number | null } & Counts;
const TOLERANCE = 1; // cells, Chebyshev
type WithCi = Metric & { ci: { precision: [number, number] | null; recall: [number, number] | null; fpr: [number, number] | null } };

function metric({ tp, fp, tn, hit, miss }: Counts): Metric {
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = hit + miss ? hit / (hit + miss) : null;
  const fpr = fp + tn ? fp / (fp + tn) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? 2 * precision * recall / (precision + recall) : null;
  return { precision, recall, fpr, f1, tp, fp, tn, hit, miss };
}

function zero(): Counts {
  return { tp: 0, fp: 0, tn: 0, hit: 0, miss: 0 };
}

function add(total: Counts, counts: Counts): void {
  total.tp += counts.tp;
  total.fp += counts.fp;
  total.tn += counts.tn;
  total.hit += counts.hit;
  total.miss += counts.miss;
}

/** Model counts at threshold bin b (predict solid iff p ≥ b / BINS). */
function modelCounts(layouts: readonly LayoutAcc[], bin: number): Counts {
  const counts = zero();
  for (const layout of layouts) {
    for (let k = 0; k < BINS; k++) {
      if (k >= bin) {
        counts.tp += layout.near[k]!;
        counts.fp += layout.far[k]!;
        counts.hit += layout.solidHit[k]!;
      } else {
        counts.tn += layout.far[k]!;
        counts.miss += layout.solidHit[k]!;
      }
    }
  }
  return counts;
}

function noneCounts(layouts: readonly LayoutAcc[]): Counts {
  const counts = zero();
  for (const layout of layouts) {
    for (let k = 0; k < BINS; k++) {
      counts.tn += layout.far[k]!;
      counts.miss += layout.solidHit[k]!;
    }
  }
  return counts;
}

/** near[k] = 1 when a truth solid (targets, inside the crop) lies within TOLERANCE cells of k. */
function markNear(targets: Uint8Array, near: Uint8Array): void {
  for (let r = 0; r < CROP; r++) {
    for (let c = 0; c < CROP; c++) {
      let found = 0;
      for (let dr = -TOLERANCE; dr <= TOLERANCE && !found; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= CROP) continue;
        for (let dc = -TOLERANCE; dc <= TOLERANCE; dc++) {
          const cc = c + dc;
          if (cc >= 0 && cc < CROP && targets[rr * CROP + cc]) { found = 1; break; }
        }
      }
      near[r * CROP + c] = found;
    }
  }
}

/** out[k] = highest value over scored cells within TOLERANCE of k, or -1 when none is scored. */
function neighbourMax(values: Float32Array, mask: Uint8Array, out: Float32Array): void {
  for (let r = 0; r < CROP; r++) {
    for (let c = 0; c < CROP; c++) {
      let best = -1;
      for (let dr = -TOLERANCE; dr <= TOLERANCE; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= CROP) continue;
        for (let dc = -TOLERANCE; dc <= TOLERANCE; dc++) {
          const cc = c + dc;
          if (cc < 0 || cc >= CROP) continue;
          const n = rr * CROP + cc;
          if (mask[n] && values[n]! > best) best = values[n]!;
        }
      }
      out[r * CROP + c] = best;
    }
  }
}

function extrapolatorCounts(layouts: readonly LayoutAcc[], config: number): Counts {
  const counts = zero();
  for (const layout of layouts) add(counts, layout.extrapolator[config]!);
  return counts;
}

function percentile(sorted: readonly number[], q: number): number {
  const position = q * (sorted.length - 1);
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
}

/** 95% percentile bootstrap over layouts (resampled with replacement). */
function bootstrap(layouts: readonly LayoutAcc[], bin: number, config: number, seed: number) {
  const perModel = layouts.map(layout => modelCounts([layout], bin));
  const perExtrapolator = layouts.map(layout => layout.extrapolator[config]!);
  const rng = createRng(seed);
  const draws = { model: { precision: [] as number[], recall: [] as number[], fpr: [] as number[] },
    extrapolator: { precision: [] as number[], recall: [] as number[], fpr: [] as number[] }, recallGain: [] as number[],
    recallDiff: [] as number[] };
  for (let b = 0; b < BOOTSTRAP && layouts.length; b++) {
    const model = zero();
    const extrapolator = zero();
    for (let n = 0; n < layouts.length; n++) {
      const pick = Math.floor(rng() * layouts.length);
      add(model, perModel[pick]!);
      add(extrapolator, perExtrapolator[pick]!);
    }
    const m = metric(model);
    const e = metric(extrapolator);
    for (const [target, value] of [[draws.model, m], [draws.extrapolator, e]] as const) {
      if (value.precision !== null) target.precision.push(value.precision);
      if (value.recall !== null) target.recall.push(value.recall);
      if (value.fpr !== null) target.fpr.push(value.fpr);
    }
    if (m.recall !== null && e.recall !== null) {
      draws.recallGain.push(m.recall - (extrapolatorQualified ? e.recall : 0));
      draws.recallDiff.push(m.recall - e.recall);
    }
  }
  const ci = (values: number[]): [number, number] | null => {
    if (values.length < BOOTSTRAP / 2) return null;
    values.sort((a, b) => a - b);
    return [round(percentile(values, 0.025)), round(percentile(values, 0.975))];
  };
  return {
    model: { precision: ci(draws.model.precision), recall: ci(draws.model.recall), fpr: ci(draws.model.fpr) },
    extrapolator: { precision: ci(draws.extrapolator.precision), recall: ci(draws.extrapolator.recall), fpr: ci(draws.extrapolator.fpr) },
    recallGain: ci(draws.recallGain),
    recallDiff: ci(draws.recallDiff),
  };
}

function round(value: number, digits = 4): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function rounded(m: Metric): Metric {
  const r = (value: number | null) => value === null ? null : round(value);
  return { ...m, precision: r(m.precision), recall: r(m.recall), fpr: r(m.fpr), f1: r(m.f1) };
}

function summarize(layouts: readonly LayoutAcc[], bin: number, config: number, seed: number) {
  const ci = bootstrap(layouts, bin, config, seed);
  const model = metric(modelCounts(layouts, bin));
  const extrapolator = metric(extrapolatorCounts(layouts, config));
  const diff = model.recall !== null && extrapolator.recall !== null ? round(model.recall - extrapolator.recall) : null;
  const gain = model.recall !== null && extrapolator.recall !== null
    ? round(model.recall - (extrapolatorQualified ? extrapolator.recall : 0)) : null;
  return {
    layouts: layouts.length, samples: layouts.reduce((total, layout) => total + layout.samples, 0),
    model: { ...rounded(model), ci: ci.model } satisfies WithCi,
    extrapolator: { ...rounded(extrapolator), ci: ci.extrapolator } satisfies WithCi,
    none: rounded(metric(noneCounts(layouts))),
    recallGain: { value: gain, ci: ci.recallGain, baseline: extrapolatorQualified ? 'frozen extrapolator' : `0: no extrapolator reached precision ${GATE.minPrecision} on val` },
    recallDiffVsExtrapolator: { value: diff, ci: ci.recallDiff },
  };
}

type Source = { kind: 'shards'; dir: string } | { kind: 'on-the-fly' };

/** Streams evaluation samples (inputs + targets + mask) grouped by layout seed. */
async function forEachSample(split: Split, range: { start: number; end: number } | undefined, source: Source,
  minAlignment: number, visit: (seed: number, category: RoomCategory, inputs: Float32Array, targets: Uint8Array, mask: Uint8Array) => void): Promise<void> {
  if (source.kind === 'on-the-fly') {
    const { start, end } = range ?? { start: 0, end: 300 };
    for (let index = start; index < end; index++) {
      const seed = layoutSeed(split, index);
      layoutSamples(seed, sample => visit(seed, sample.category, sample.inputs, sample.targets, sample.mask), minAlignment);
      if ((index - start + 1) % 25 === 0) console.log(`  ${index - start + 1}/${end - start} layouts`);
    }
    return;
  }
  const dir = join(source.dir, split);
  const glob = new Bun.Glob('shard-*.json');
  const headers = (await Array.fromAsync(glob.scan({ cwd: dir }))).sort();
  if (!headers.length) throw new Error(`No shards in ${dir}; run generate.ts --split ${split} first`);
  for (const name of headers) {
    const header = await Bun.file(join(dir, name)).json() as ShardHeader;
    if (header.format !== 'bb8-ml-mapcomp-dataset' || header.version !== 1 || header.featureVersion !== 1 || header.split !== split) {
      throw new Error(`${name}: unsupported dataset header`);
    }
    const bytes = await Bun.file(join(dir, name.replace(/\.json$/, '.bin'))).arrayBuffer();
    const [inputs, targets, mask] = ['inputs', 'targets', 'mask'].map(arrayName => {
      const spec = header.arrays.find(array => array.name === arrayName);
      if (!spec) throw new Error(`${name}: missing array ${arrayName}`);
      return spec;
    }) as [ShardHeader['arrays'][number], ShardHeader['arrays'][number], ShardHeader['arrays'][number]];
    if (bytes.byteLength !== inputs.byteLength + targets.byteLength + mask.byteLength) throw new Error(`${name}: bin size mismatch`);
    const inputView = new Float32Array(bytes, inputs.offsetBytes, header.count * INPUT_FLOATS);
    const targetView = new Uint8Array(bytes, targets.offsetBytes, header.count * CELLS);
    const maskView = new Uint8Array(bytes, mask.offsetBytes, header.count * CELLS);
    header.samples.forEach((sample, n) => {
      const index = sample.layoutSeed - layoutSeed(split, 0);
      if (range && (index < range.start || index >= range.end)) return;
      if (sample.alignment < minAlignment) return;
      visit(sample.layoutSeed, sample.category, inputView.subarray(n * INPUT_FLOATS, (n + 1) * INPUT_FLOATS),
        targetView.subarray(n * CELLS, (n + 1) * CELLS), maskView.subarray(n * CELLS, (n + 1) * CELLS));
    });
  }
}

async function loadModel(dir: string): Promise<MapCompleterModel> {
  const manifest: unknown = await Bun.file(join(dir, 'manifest.json')).json();
  const weights = new Uint8Array(await Bun.file(join(dir, 'weights.bin')).arrayBuffer());
  const bundle = decodeModelBundle(manifest, weights);
  if (!bundle.ok) throw new Error(`${dir}: ${bundle.error}`);
  const model = createMapCompleter(bundle.value);
  if (!model.ok) throw new Error(`${dir}: ${model.error}`);
  return model.value;
}

function parseRange(text: string | undefined): { start: number; end: number } | undefined {
  if (text === undefined) return;
  const match = /^(\d+):(\d+)$/.exec(text);
  const start = Number(match?.[1]);
  const end = Number(match?.[2]);
  if (!match || !(end > start)) throw new Error(`Expected --layouts start:end, got ${text}`);
  return { start, end };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      split: { type: 'string' }, artifact: { type: 'string', default: 'tools/ml/artifacts/map-completer' },
      'select-threshold': { type: 'boolean' }, threshold: { type: 'string' }, layouts: { type: 'string' },
      data: { type: 'string' }, out: { type: 'string' }, 'extrapolator-params': { type: 'string', default: PARAMS_FILE },
      'min-alignment': { type: 'string' }, 'phase10-map': { type: 'string' }, help: { type: 'boolean' },
    },
  });
  if (values.help || !values.split || !values.out) {
    console.log('bun tools/ml/map-completion/evaluate.ts --split val|test --out report.json [--artifact dir] ' +
      '[--select-threshold] [--threshold p] [--layouts 0:300] [--data tools/ml/data/map-completion] ' +
      '[--extrapolator-params file] [--min-alignment 0..1] [--phase10-map dir]');
    return;
  }
  if (!isSplit(values.split) || values.split === 'train') throw new Error('Expected --split val or test');
  const split = values.split;
  const select = !!values['select-threshold'];
  if (select && split !== 'val') throw new Error('--select-threshold is only allowed on the validation split');
  const range = parseRange(values.layouts);
  const source: Source = values.data ? { kind: 'shards', dir: resolve(values.data) } : { kind: 'on-the-fly' };
  const minAlignment = values['min-alignment'] === undefined ? SAMPLER.minAlignment : Number(values['min-alignment']);
  if (!(minAlignment >= 0 && minAlignment <= 1)) throw new Error('--min-alignment must be within [0, 1]');
  const phase10 = values['phase10-map'] ? offlineMap(resolve(values['phase10-map'])) : undefined;
  if (phase10 && !values.data) {
    throw new Error('Use --phase10-map with a common --data directory');
  }
  const v2Output = new Float32Array(CELLS * 7);
  const model = phase10 ? {
    manifest: phase10.manifest,
    workspaceBytes: phase10.workspaceBytes,
    forward(input: Float32Array, output: Float32Array) {
      const result = phase10.forward(input, v2Output);
      if (!result.ok) throw new Error(result.error);
      extractMapV2Channel(v2Output, 0, output);
      const exponent = 1 / phase10.wallTemperature;
      for (let i = 0; i < output.length; i++) {
        const p = output[i]!;
        if (p > 0 && p < 1) output[i] = 1 / (1 + ((1 - p) / p) ** exponent);
      }
    },
  } : await loadModel(resolve(values.artifact));
  const { manifest } = model;

  // Frozen settings (test) or the grid to search (val).
  let threshold: { value: number; source: string } | undefined;
  const cliThreshold = values.threshold === undefined ? undefined : Number(values.threshold);
  if (cliThreshold !== undefined && !(cliThreshold > 0 && cliThreshold < 1)) throw new Error('--threshold must be within (0, 1)');
  if (!select) {
    const frozen = manifest.metadata?.decisionThreshold;
    if (cliThreshold !== undefined) threshold = { value: cliThreshold, source: '--threshold' };
    else if (typeof frozen === 'number' && frozen > 0 && frozen < 1) threshold = { value: frozen, source: 'manifest metadata.decisionThreshold' };
    else throw new Error('No frozen threshold: pass --threshold or set metadata.decisionThreshold in the manifest');
  }
  let configs: ExtrapolatorParams[];
  if (select && !phase10) configs = extrapolatorGrid();
  else {
    const file = Bun.file(resolve(values['extrapolator-params']));
    if (!await file.exists()) throw new Error(`Missing ${values['extrapolator-params']}: run the validation split with --select-threshold first`);
    const saved = await file.json() as { params?: unknown; qualifiesAtGatePrecision?: unknown; decisionThreshold?: unknown; model?: { sha256?: unknown } };
    // The test split must use what validation froze for these very weights.
    // A frozen Phase 9 extrapolator is also the common comparator for Map v2.
    if (!phase10 && saved.model?.sha256 !== manifest.weights.sha256) {
      throw new Error(`${values['extrapolator-params']} was frozen for other weights: run the validation split with --select-threshold first`);
    }
    if (!phase10 && cliThreshold === undefined && saved.decisionThreshold !== threshold!.value) {
      throw new Error(`Manifest decisionThreshold ${threshold!.value} differs from the validation-frozen ${String(saved.decisionThreshold)}; copy it into the manifest`);
    }
    if (!isExtrapolatorParams(saved.params)) throw new Error(`${values['extrapolator-params']}: invalid params`);
    if (typeof saved.qualifiesAtGatePrecision !== 'boolean') throw new Error(`${values['extrapolator-params']}: missing qualifiesAtGatePrecision`);
    extrapolatorQualified = saved.qualifiesAtGatePrecision;
    configs = [saved.params];
  }

  console.log(`Evaluating ${manifest.modelId} ${manifest.modelVersion} on ${split} ` +
    `(${source.kind === 'shards' ? source.dir : 'on-the-fly'}${range ? `, layouts ${range.start}:${range.end}` : ''}), ` +
    `${configs.length} extrapolator configuration(s).`);
  const layouts = new Map<number, LayoutAcc>();
  const probabilities = new Float32Array(CELLS);
  const extrapolated = new Float32Array(CELLS);
  const scratch = new Uint8Array(CELLS);
  const near = new Uint8Array(CELLS);
  const neighbourP = new Float32Array(CELLS);
  const forwardMs: number[] = [];
  const started = performance.now();
  await forEachSample(split, range, source, minAlignment, (seed, category, inputs, targets, mask) => {
    let layout = layouts.get(seed);
    if (!layout) {
      layout = { seed, category, samples: 0, near: new Int32Array(BINS), far: new Int32Array(BINS),
        solidHit: new Int32Array(BINS), extrapolator: configs.map(zero) };
      layouts.set(seed, layout);
    }
    layout.samples++;
    const t0 = performance.now();
    model.forward(inputs, probabilities);
    forwardMs.push(performance.now() - t0);
    const toBin = (p: number) => Math.min(BINS - 1, Math.floor(p * BINS));
    markNear(targets, near);
    neighbourMax(probabilities, mask, neighbourP);
    for (let k = 0; k < CELLS; k++) {
      if (!mask[k]) continue;
      const p = probabilities[k]!;
      if (!(p >= 0 && p <= 1)) throw new Error(`Model output ${p} is not a probability`);
      if (near[k]) layout.near[toBin(p)]!++;
      else layout.far[toBin(p)]!++;
      if (targets[k]) layout.solidHit[toBin(neighbourP[k]!)]!++; // k itself is scored, so ≥ 0
    }
    configs.forEach((params, c) => {
      extrapolateWalls(inputs, params, extrapolated, scratch);
      neighbourMax(extrapolated, mask, neighbourP);
      const counts = layout.extrapolator[c]!;
      for (let k = 0; k < CELLS; k++) {
        if (!mask[k]) continue;
        const predicted = extrapolated[k]! >= 0.5;
        if (near[k]) { if (predicted) counts.tp++; }
        else if (predicted) counts.fp++;
        else counts.tn++;
        if (targets[k]) {
          if (neighbourP[k]! >= 0.5) counts.hit++;
          else counts.miss++;
        }
      }
    });
  });
  const list = [...layouts.values()].sort((a, b) => a.seed - b.seed);
  if (!list.length) throw new Error('No evaluation samples');

  // Validation: freeze the threshold and the extrapolator parameters.
  let selection: Record<string, unknown> | undefined;
  let config = 0;
  if (select) {
    let chosen: number | undefined;
    let best = { bin: BINS / 2, f1: -1 };
    const curve: Record<string, unknown>[] = [];
    for (let bin = 1; bin < BINS; bin++) {
      const m = metric(modelCounts(list, bin));
      if (bin % 50 === 0) curve.push({ threshold: bin / BINS, ...rounded(m) });
      if (m.tp + m.fp < MIN_PREDICTED) continue;
      if (chosen === undefined && (m.precision ?? 0) >= GATE.minPrecision && (m.fpr ?? 1) <= GATE.maxFpr) chosen = bin;
      if ((m.f1 ?? 0) > best.f1) best = { bin, f1: m.f1 ?? 0 };
    }
    const bin = chosen ?? best.bin;
    threshold = { value: bin / BINS, source: chosen !== undefined
      ? `selected on val: smallest threshold with precision ≥ ${GATE.minPrecision} and FPR ≤ ${GATE.maxFpr}`
      : 'selected on val: no threshold met precision/FPR; best F1 instead' };
    selection = {
      threshold: threshold.value, constraintsMet: chosen !== undefined, bestF1Threshold: best.bin / BINS, curve,
    };
    console.log(`Selected decision threshold ${threshold.value} (${threshold.source}).`);
    if (!phase10) {
      const grid = configs.map((params, c) => ({ params, ...rounded(metric(extrapolatorCounts(list, c))) }));
      const precise = grid.map((entry, c) => ({ entry, c })).filter(({ entry }) => (entry.precision ?? 0) >= GATE.minPrecision);
      const pick = precise.length
        ? precise.reduce((a, b) => ((b.entry.recall ?? 0) > (a.entry.recall ?? 0) ? b : a))
        : grid.map((entry, c) => ({ entry, c })).reduce((a, b) => ((b.entry.f1 ?? 0) > (a.entry.f1 ?? 0) ? b : a));
      config = pick.c;
      extrapolatorQualified = precise.length > 0;
      const rule = precise.length ? `max recall with precision ≥ ${GATE.minPrecision}` : `no configuration reached precision ${GATE.minPrecision}; best F1`;
      await Bun.write(resolve(values['extrapolator-params']), JSON.stringify({
        note: 'Frozen on the validation split by evaluate.ts --select-threshold; used unchanged on the test split.',
        params: pick.entry.params, rule, qualifiesAtGatePrecision: precise.length > 0, decisionThreshold: threshold.value,
        validation: { layouts: list.length, ...pick.entry, params: undefined },
        model: { modelId: manifest.modelId, modelVersion: manifest.modelVersion, sha256: manifest.weights.sha256 },
      }, null, 2) + '\n');
      console.log(`Selected extrapolator ${JSON.stringify(pick.entry.params)} (${rule}); wrote ${values['extrapolator-params']}.`);
      selection.extrapolator = { params: pick.entry.params, rule, grid };
    }
  }
  const bin = Math.round(threshold!.value * BINS);
  if (Math.abs(bin / BINS - threshold!.value) > 1e-9) console.log(`Threshold ${threshold!.value} is evaluated at ${bin / BINS} (bin resolution 1/${BINS}).`);

  const overall = summarize(list, bin, config, BOOTSTRAP_SEED);
  const perCategory: Record<string, ReturnType<typeof summarize>> = {};
  ROOM_CATEGORIES.forEach((category, n) => {
    const subset = list.filter(layout => layout.category === category);
    if (subset.length) perCategory[category] = summarize(subset, bin, config, BOOTSTRAP_SEED + n + 1);
  });
  const categories = Object.keys(perCategory).length;
  const criteria = {
    layouts: { value: list.length, required: GATE.minLayouts, met: list.length >= GATE.minLayouts },
    categories: { value: categories, required: ROOM_CATEGORIES.length, met: categories === ROOM_CATEGORIES.length },
    precision: { value: overall.model.precision, required: GATE.minPrecision, met: (overall.model.precision ?? 0) >= GATE.minPrecision },
    fpr: { value: overall.model.fpr, required: GATE.maxFpr, met: overall.model.fpr !== null && overall.model.fpr <= GATE.maxFpr },
    recallGain: { value: overall.recallGain.value, required: GATE.minRecallGain, met: (overall.recallGain.value ?? -1) >= GATE.minRecallGain },
  };
  const passed = Object.values(criteria).every(criterion => criterion.met);
  const sorted = forwardMs.slice().sort((a, b) => a - b);
  const report = {
    report: 'bb8-ml-mapcomp-eval', version: 1, split,
    model: { modelId: manifest.modelId, modelVersion: manifest.modelVersion, architecture: manifest.architecture, sha256: manifest.weights.sha256 },
    source: source.kind === 'shards' ? { kind: 'shards', dir: values.data } : { kind: 'on-the-fly', layouts: range ?? { start: 0, end: 300 } },
    sampler: { ...SAMPLER, minAlignmentApplied: minAlignment },
    population: 'scored cells: unobserved, inside the truth grid, truth free or truth surface (solid with a free 8-neighbour)',
    scoring: `${TOLERANCE}-cell tolerance (ADR-028): TP = predicted with a truth solid within ${TOLERANCE} cell; recall = truth-solid scored cells with a prediction within ${TOLERANCE} cell; FPR over scored cells with no solid within ${TOLERANCE} cell`,
    threshold, extrapolator: { params: configs[config], source: select ? 'selected on val (this run)' : values['extrapolator-params'] },
    overall, perCategory,
    ...(selection && { selection }),
    gates: split === 'test'
      ? { sim: passed ? 'passed' : 'failed', criteria }
      : { sim: 'pending', note: 'Informational on the validation split; the sim gate is decided on the held-out test split.', wouldPass: passed, criteria },
    inference: {
      runtime: `Bun ${Bun.version}`, forwards: sorted.length, workspaceBytes: model.workspaceBytes,
      meanMs: round(sorted.reduce((a, b) => a + b, 0) / sorted.length, 3),
      p50Ms: round(percentile(sorted, 0.5), 3), p95Ms: round(percentile(sorted, 0.95), 3),
    },
    seconds: round((performance.now() - started) / 1000, 1),
  };
  const out = resolve(values.out);
  await mkdir(dirname(out), { recursive: true });
  await Bun.write(out, JSON.stringify(report, null, 2) + '\n');
  await Bun.write(out.replace(/\.json$/, '') + '.md', markdown(report));
  console.log(markdown(report));
  console.log(`Wrote ${out} and its .md summary.`);
}

type Report = {
  split: string; model: { modelId: string; modelVersion: string; sha256: string };
  threshold?: { value: number; source: string }; extrapolator: { params?: ExtrapolatorParams };
  overall: ReturnType<typeof summarize>; perCategory: Record<string, ReturnType<typeof summarize>>;
  gates: { sim: string; criteria: Record<string, { value: number | null; required: number; met: boolean }> };
  inference: { meanMs: number; p95Ms: number; forwards: number };
};

function markdown(report: Report): string {
  const pct = (value: number | null) => value === null ? '–' : `${(100 * value).toFixed(1)}%`;
  const ci = (range: [number, number] | null) => range ? ` [${pct(range[0])}, ${pct(range[1])}]` : '';
  const row = (name: string, s: ReturnType<typeof summarize>) =>
    `| ${name} | ${s.layouts} | ${s.samples} | ${pct(s.model.precision)}${ci(s.model.ci.precision)} | ${pct(s.model.recall)}${ci(s.model.ci.recall)} | ` +
    `${pct(s.model.fpr)}${ci(s.model.ci.fpr)} | ${pct(s.extrapolator.precision)} | ${pct(s.extrapolator.recall)}${ci(s.extrapolator.ci.recall)} | ` +
    `${pct(s.extrapolator.fpr)} | ${pct(s.recallGain.value)}${ci(s.recallGain.ci)} | ${pct(s.recallDiffVsExtrapolator.value)}${ci(s.recallDiffVsExtrapolator.ci)} |`;
  const lines = [
    `# Map completer evaluation — ${report.split}`,
    '',
    `Model \`${report.model.modelId}\` ${report.model.modelVersion} (sha256 \`${report.model.sha256.slice(0, 12)}…\`), ` +
      `threshold ${report.threshold?.value} (${report.threshold?.source}); extrapolator ${JSON.stringify(report.extrapolator.params)}.`,
    'Metrics over scored unknown cells with one-cell tolerance (ADR-028); 95% bootstrap intervals resample layouts. "None" predicts nothing (recall 0, FPR 0).',
    '',
    `Recall gain is against ${report.overall.recallGain.baseline} (doc 18 §3: recall at precision ≥ ${GATE.minPrecision}); ` +
      '"Recall − extrap." is the raw difference to the frozen extrapolator at its own precision.',
    '',
    '| Category | Layouts | Samples | Model precision | Model recall | Model FPR | Extrap. precision | Extrap. recall | Extrap. FPR | Recall gain | Recall − extrap. |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    row('**all**', report.overall),
    ...Object.entries(report.perCategory).map(([name, s]) => row(name, s)),
    '',
    `Sim gate (doc 18 §3): **${report.gates.sim}**` + (report.split === 'test' ? '' : ' (decided on the test split only)') + '.',
    ...Object.entries(report.gates.criteria).map(([name, c]) =>
      `- ${name}: ${c.value === null ? '–' : round(c.value)} (required ${name === 'fpr' ? '≤' : '≥'} ${c.required}) ${c.met ? 'met' : 'NOT met'}`),
    '',
    `TypeScript forward in Bun: mean ${report.inference.meanMs} ms, p95 ${report.inference.p95Ms} ms over ${report.inference.forwards} forwards.`,
    '',
  ];
  return lines.join('\n');
}

if (import.meta.main) main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
