import { describe, expect, test } from 'bun:test';
import {
  encodeLogEta,
  encodeLogEtaWithFlags,
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_CANDIDATE_V2_DIM,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_GRAPH_NEIGHBOR_DIM,
  PHASE10_GRAPH_NEIGHBORS,
  PHASE10_GRAPH_SUMMARY_DIM,
  PHASE10_MAP_V2_SCHEMA,
  PHASE10_POLICY_SCHEMA,
  PHASE10_SPATIAL_CHANNELS,
  PHASE10_SPATIAL_GRID_SIZE,
  PHASE10_SPATIAL_PATCH_LEN,
  PHASE10_SPATIAL_POLICY_V2_SCHEMA,
  PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES,
  PHASE10_SPATIAL_V2_VERSION,
} from '../../shared/phase10';
import { createRng } from '../../shared/rng';
import { sha256Hex } from '../../shared/sha256';
import {
  createSpatialPolicyState,
  decodePhase10Bundle,
  extractMapV2Channel,
  extractSpatialPatchV2,
  loadPhase10MapCompleter,
  loadPhase10Policy,
  loadPhase10SpatialPolicy,
  PHASE10_MAP_V2_TENSORS,
  PHASE10_MASKED_LOGIT,
  PHASE10_MODEL_FORMAT,
  PHASE10_MODEL_FORMAT_VERSION,
  PHASE10_POLICY_TENSORS,
  PHASE10_SPATIAL_POLICY_V2_TENSORS,
  quantizeWorldToCell,
  resetSpatialPolicyState,
  stepPhase10SpatialPolicy,
  type SpatialPolicyInput,
} from './phase10Index';

function unwrap<T>(res: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

/** Packs synthetic Float32 tensors into a valid little-endian Phase 10 bundle in memory. */
function makeBundle(
  architecture: string,
  modelId: string,
  specs: readonly (readonly [string, readonly number[]])[],
  fill: (name: string, idx: number, rng: () => number) => number,
  metadata: Record<string, unknown>,
  seed: number,
): { manifest: Record<string, unknown>; weights: Uint8Array; rawTensors: Map<string, Float32Array> } {
  const rng = createRng(seed);
  const rawTensors = new Map<string, Float32Array>();
  let totalBytes = 0;
  const tensorSpecs: { name: string; shape: number[]; dtype: 'float32'; offsetBytes: number; byteLength: number }[] = [];
  for (const [name, shape] of specs) {
    const count = shape.reduce((a, b) => a * b, 1);
    const arr = new Float32Array(count);
    for (let k = 0; k < count; k++) arr[k] = fill(name, k, rng);
    rawTensors.set(name, arr);
    const byteLength = count * 4;
    tensorSpecs.push({ name, shape: [...shape], dtype: 'float32', offsetBytes: totalBytes, byteLength });
    totalBytes += byteLength;
  }
  const weights = new Uint8Array(totalBytes);
  const view = new DataView(weights.buffer);
  for (const spec of tensorSpecs) {
    const arr = rawTensors.get(spec.name)!;
    for (let k = 0; k < arr.length; k++) view.setFloat32(spec.offsetBytes + 4 * k, arr[k]!, true);
  }
  const manifest = {
    format: PHASE10_MODEL_FORMAT,
    formatVersion: PHASE10_MODEL_FORMAT_VERSION,
    modelId,
    modelVersion: '1.0.0-test',
    architecture,
    featureVersion: 1,
    weights: { file: 'weights.bin', byteOrder: 'little-endian', byteLength: totalBytes, sha256: sha256Hex(weights) },
    tensors: tensorSpecs,
    metadata,
  };
  return { manifest, weights, rawTensors };
}

/** Independent float64 reference implementation of Phase10PolicyGRU (matches PyTorch GRUCell equations). */
function refPolicyStep(
  tensors: Map<string, Float32Array>,
  features: Float32Array,
  mask: Uint8Array,
  hPrev: Float64Array,
): { logits: number[]; hNext: Float64Array } {
  const linear = (x: ArrayLike<number>, w: Float32Array, b: Float32Array, inD: number, outD: number): number[] => {
    const out = Array.from(b, (v) => Number(v));
    for (let i = 0; i < inD; i++) {
      for (let o = 0; o < outD; o++) out[o] = out[o]! + x[i]! * w[i * outD + o]!;
    }
    return out;
  };
  const C = PHASE10_POLICY_SCHEMA.candidateEmbedDim;
  const H = PHASE10_POLICY_SCHEMA.gruHiddenDim;
  const emb: number[][] = [];
  let valid = 0;
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!mask[i]) {
      emb.push(new Array<number>(C).fill(0));
      continue;
    }
    valid++;
    const slice = features.subarray(PHASE10_GLOBAL_DIM + i * PHASE10_CANDIDATE_DIM, PHASE10_GLOBAL_DIM + (i + 1) * PHASE10_CANDIDATE_DIM);
    emb.push(linear(slice, tensors.get('cand_fc1.weight')!, tensors.get('cand_fc1.bias')!, PHASE10_CANDIDATE_DIM, C).map((v) => Math.max(0, v)));
  }
  const mean = new Array<number>(C).fill(0);
  const max = new Array<number>(C).fill(-Infinity);
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!mask[i]) continue;
    for (let c = 0; c < C; c++) {
      mean[c] = mean[c]! + emb[i]![c]! / valid;
      max[c] = Math.max(max[c]!, emb[i]![c]!);
    }
  }
  const ctxIn = [...features.subarray(0, PHASE10_GLOBAL_DIM), ...mean, ...max];
  const gruIn = linear(ctxIn, tensors.get('ctx_fc.weight')!, tensors.get('ctx_fc.bias')!, ctxIn.length, H).map((v) => Math.max(0, v));
  const gi = linear(gruIn, tensors.get('gru.weight_ih')!, tensors.get('gru.bias_ih')!, H, 3 * H);
  const gh = linear(hPrev, tensors.get('gru.weight_hh')!, tensors.get('gru.bias_hh')!, H, 3 * H);
  const hNext = new Float64Array(H);
  for (let j = 0; j < H; j++) {
    const r = 1 / (1 + Math.exp(-(gi[j]! + gh[j]!)));
    const z = 1 / (1 + Math.exp(-(gi[H + j]! + gh[H + j]!)));
    const n = Math.tanh(gi[2 * H + j]! + r * gh[2 * H + j]!);
    hNext[j] = (1 - z) * n + z * hPrev[j]!;
  }
  const logits: number[] = [];
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!mask[i]) {
      logits.push(PHASE10_MASKED_LOGIT);
      continue;
    }
    const sIn = [...emb[i]!, ...hNext];
    const sHid = linear(sIn, tensors.get('score_fc1.weight')!, tensors.get('score_fc1.bias')!, sIn.length, PHASE10_POLICY_SCHEMA.scoreHiddenDim).map((v) => Math.max(0, v));
    logits.push(linear(sHid, tensors.get('score_fc2.weight')!, tensors.get('score_fc2.bias')!, PHASE10_POLICY_SCHEMA.scoreHiddenDim, 1)[0]!);
  }
  return { logits, hNext };
}

describe('brain/ml Phase 10 parity, recurrence, and fail-closed gates', () => {
  test('policy GRU matches reference across recurrent steps, resets cleanly, and fails closed', () => {
    const meta = { actionSetVersion: 1, gates: { sim: 'passed', real: 'pending' } };
    const { manifest, weights, rawTensors } = makeBundle(
      PHASE10_POLICY_SCHEMA.architecture,
      PHASE10_POLICY_SCHEMA.modelId,
      PHASE10_POLICY_TENSORS,
      (_name, _k, rng) => (rng() - 0.5) * 0.25,
      meta,
      42,
    );

    // Fail-closed gate checks: real gate is pending, untrained is rejected, 1-bit flip is rejected.
    expect(loadPhase10Policy(manifest, weights, { requireSimGate: true, requireRealGate: true }).ok).toBe(false);
    expect(loadPhase10Policy({ ...manifest, metadata: { ...meta, untrained: true } }, weights).ok).toBe(false);
    const corrupted = weights.slice();
    corrupted[corrupted.length >> 1]! ^= 1;
    expect(decodePhase10Bundle(manifest, corrupted).ok).toBe(false);

    const policy = unwrap(loadPhase10Policy(manifest, weights, { requireSimGate: true }));
    const rng = createRng(99);
    const steps = [0, 1, 2].map(() => {
      const f = new Float32Array(PHASE10_FEATURE_DIM);
      for (let k = 0; k < f.length; k++) f[k] = (rng() - 0.5) * 2;
      const m = new Uint8Array(PHASE10_CANDIDATE_SLOTS);
      for (let i = 0; i < m.length; i++) m[i] = rng() > 0.35 ? 1 : 0;
      m[2] = 1; // guarantee at least one valid candidate
      return { f, m };
    });

    // Multi-step recurrence parity vs independent float64 reference.
    let hRef: Float64Array = new Float64Array(PHASE10_POLICY_SCHEMA.gruHiddenDim);
    const firstRunLogits: Float32Array[] = [];
    for (const { f, m } of steps) {
      const out = new Float32Array(PHASE10_CANDIDATE_SLOTS);
      const chosen = unwrap(policy.step(f, m, out));
      expect(m[chosen]).toBe(1);
      const ref = refPolicyStep(rawTensors, f, m, hRef);
      hRef = ref.hNext;
      for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
        if (m[i] === 0) expect(out[i]).toBe(PHASE10_MASKED_LOGIT);
        else expect(Math.abs(out[i]! - ref.logits[i]!) / Math.max(1, Math.abs(ref.logits[i]!))).toBeLessThanOrEqual(1e-4);
      }
      firstRunLogits.push(out);
    }

    // Fail-closed runtime safety: NaN feature or empty mask returns error/-1 without mutating hidden state.
    const hBefore = new Float32Array(policy.hiddenSize);
    const hAfter = new Float32Array(policy.hiddenSize);
    policy.copyHiddenState(hBefore);
    const badFeat = steps[0]!.f.slice();
    badFeat[7] = Number.NaN;
    expect(policy.decide(badFeat, steps[0]!.m)).toBe(-1);
    expect(policy.decide(steps[0]!.f, new Uint8Array(PHASE10_CANDIDATE_SLOTS))).toBe(-1);
    policy.copyHiddenState(hAfter);
    expect(new Uint8Array(hAfter.buffer)).toEqual(new Uint8Array(hBefore.buffer));

    // Session reset reproduces step sequence bit-identically.
    policy.reset();
    for (let s = 0; s < steps.length; s++) {
      const out = new Float32Array(PHASE10_CANDIDATE_SLOTS);
      unwrap(policy.step(steps[s]!.f, steps[s]!.m, out));
      expect(new Uint8Array(out.buffer)).toEqual(new Uint8Array(firstRunLogits[s]!.slice().buffer));
    }
  });

  test('map completer v2 matches analytical channel activations, repeats bit-identically, and fails closed', () => {
    const headBias = [-0.8, 0.4, -0.5, 0.2, -1.1, 0.9, -0.3];
    const meta = { gates: { sim: 'pending', real: 'pending' }, calibration: { wallTemperature: 1.25 } };
    const { manifest, weights } = makeBundle(
      PHASE10_MAP_V2_SCHEMA.architecture,
      PHASE10_MAP_V2_SCHEMA.modelId,
      PHASE10_MAP_V2_TENSORS,
      (name, k) => (name === 'head.bias' ? headBias[k]! : 0),
      meta,
      7,
    );

    expect(loadPhase10MapCompleter(manifest, weights, { requireSimGate: true }).ok).toBe(false);
    const model = unwrap(loadPhase10MapCompleter(manifest, weights));
    expect(model.wallTemperature).toBe(1.25);

    const input = new Float32Array(64 * 64 * 3).fill(0.5);
    const out1 = new Float32Array(64 * 64 * 7);
    const out2 = new Float32Array(64 * 64 * 7);
    unwrap(model.forward(input, out1));
    unwrap(model.forward(input, out2));
    expect(new Uint8Array(out2.buffer)).toEqual(new Uint8Array(out1.buffer));

    // With zero conv weights and known head.bias, every pixel must equal exact sigmoid/tanh(headBias).
    const expected = [
      1 / (1 + Math.exp(-headBias[0]!)),
      Math.tanh(headBias[1]!),
      Math.tanh(headBias[2]!),
      1 / (1 + Math.exp(-headBias[3]!)),
      1 / (1 + Math.exp(-headBias[4]!)),
      1 / (1 + Math.exp(-headBias[5]!)),
      1 / (1 + Math.exp(-headBias[6]!)),
    ];
    for (let ch = 0; ch < 7; ch++) {
      expect(Math.abs(out1[ch]! - expected[ch]!)).toBeLessThanOrEqual(1e-6);
      expect(Math.abs(out1[4095 * 7 + ch]! - expected[ch]!)).toBeLessThanOrEqual(1e-6);
    }

    const wallOnly = new Float32Array(64 * 64);
    extractMapV2Channel(out1, 0, wallOnly);
    expect(wallOnly[0]).toBe(out1[0]);

    // Non-finite input fails closed.
    input[100] = Number.POSITIVE_INFINITY;
    expect(model.forward(input, out1).ok).toBe(false);
  });
});

/** Independent float64 reference implementation of SpatialPolicyNetV2 (matches PyTorch layer-for-layer). */
function refSpatialPolicyV2Step(
  tensors: Map<string, Float32Array>,
  input: SpatialPolicyInput,
  hPrev: Float64Array,
): { logits: number[]; hNext: Float64Array } {
  const linear = (x: ArrayLike<number>, w: Float32Array, b: Float32Array, inD: number, outD: number): number[] => {
    const out = Array.from(b, (v) => Number(v));
    for (let i = 0; i < inD; i++) {
      for (let o = 0; o < outD; o++) out[o] = out[o]! + x[i]! * w[i * outD + o]!;
    }
    return out;
  };
  const conv3x3s2 = (x: ArrayLike<number>, h: number, w: number, cin: number, wt: Float32Array, b: Float32Array, cout: number): number[] => {
    const outH = Math.floor((h + 2 - 3) / 2) + 1;
    const outW = Math.floor((w + 2 - 3) / 2) + 1;
    const out = new Array<number>(outH * outW * cout).fill(0);
    for (let oy = 0; oy < outH; oy++) {
      for (let ox = 0; ox < outW; ox++) {
        const o = (oy * outW + ox) * cout;
        for (let co = 0; co < cout; co++) out[o + co] = b[co]!;
        for (let ky = 0; ky < 3; ky++) {
          const iy = oy * 2 + ky - 1;
          if (iy < 0 || iy >= h) continue;
          for (let kx = 0; kx < 3; kx++) {
            const ix = ox * 2 + kx - 1;
            if (ix < 0 || ix >= w) continue;
            const iBase = (iy * w + ix) * cin;
            for (let ci = 0; ci < cin; ci++) {
              const v = x[iBase + ci]!;
              const wBase = ((ky * 3 + kx) * cin + ci) * cout;
              for (let co = 0; co < cout; co++) out[o + co] = out[o + co]! + v * wt[wBase + co]!;
            }
          }
        }
        for (let co = 0; co < cout; co++) out[o + co] = Math.max(0, out[o + co]!);
      }
    }
    return out;
  };
  const sepConvS2 = (
    x: ArrayLike<number>,
    h: number,
    w: number,
    cin: number,
    dwW: Float32Array,
    dwB: Float32Array,
    pwW: Float32Array,
    pwB: Float32Array,
    cout: number,
  ): number[] => {
    const outH = Math.floor((h + 2 - 3) / 2) + 1;
    const outW = Math.floor((w + 2 - 3) / 2) + 1;
    const dwOut = new Array<number>(outH * outW * cin).fill(0);
    for (let oy = 0; oy < outH; oy++) {
      for (let ox = 0; ox < outW; ox++) {
        const o = (oy * outW + ox) * cin;
        for (let c = 0; c < cin; c++) dwOut[o + c] = dwB[c]!;
        for (let ky = 0; ky < 3; ky++) {
          const iy = oy * 2 + ky - 1;
          if (iy < 0 || iy >= h) continue;
          for (let kx = 0; kx < 3; kx++) {
            const ix = ox * 2 + kx - 1;
            if (ix < 0 || ix >= w) continue;
            const iBase = (iy * w + ix) * cin;
            const wBase = (ky * 3 + kx) * cin;
            for (let c = 0; c < cin; c++) dwOut[o + c] = dwOut[o + c]! + x[iBase + c]! * dwW[wBase + c]!;
          }
        }
      }
    }
    const out = new Array<number>(outH * outW * cout).fill(0);
    for (let p = 0; p < outH * outW; p++) {
      const i = p * cin;
      const o = p * cout;
      for (let co = 0; co < cout; co++) out[o + co] = pwB[co]!;
      for (let ci = 0; ci < cin; ci++) {
        for (let co = 0; co < cout; co++) out[o + co] = out[o + co]! + dwOut[i + ci]! * pwW[ci * cout + co]!;
      }
      for (let co = 0; co < cout; co++) out[o + co] = Math.max(0, out[o + co]!);
    }
    return out;
  };

  // Spatial branch
  const c0 = conv3x3s2(
    input.spatialPatch,
    PHASE10_SPATIAL_GRID_SIZE,
    PHASE10_SPATIAL_GRID_SIZE,
    PHASE10_SPATIAL_CHANNELS,
    tensors.get('spatial_conv0.weight')!,
    tensors.get('spatial_conv0.bias')!,
    12,
  );
  const s1 = sepConvS2(
    c0,
    16,
    16,
    12,
    tensors.get('spatial_sep1.dw.weight')!,
    tensors.get('spatial_sep1.dw.bias')!,
    tensors.get('spatial_sep1.pw.weight')!,
    tensors.get('spatial_sep1.pw.bias')!,
    16,
  );
  const s2 = sepConvS2(
    s1,
    8,
    8,
    16,
    tensors.get('spatial_sep2.dw.weight')!,
    tensors.get('spatial_sep2.dw.bias')!,
    tensors.get('spatial_sep2.pw.weight')!,
    tensors.get('spatial_sep2.pw.bias')!,
    24,
  );
  const quad: number[] = [];
  for (let qy = 0; qy < 2; qy++) {
    for (let qx = 0; qx < 2; qx++) {
      for (let c = 0; c < 24; c++) {
        const v =
          0.25 *
          (s2[((qy * 2) * 4 + qx * 2) * 24 + c]! +
            s2[((qy * 2) * 4 + qx * 2 + 1) * 24 + c]! +
            s2[((qy * 2 + 1) * 4 + qx * 2) * 24 + c]! +
            s2[((qy * 2 + 1) * 4 + qx * 2 + 1) * 24 + c]!);
        quad.push(v);
      }
    }
  }
  const spatialEmb = linear(quad, tensors.get('spatial_fc.weight')!, tensors.get('spatial_fc.bias')!, 96, 32).map((v) =>
    Math.max(0, v),
  );

  // Candidate branch
  const candEmb: number[][] = [];
  let validCands = 0;
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!input.candidateMask[i]) {
      candEmb.push(new Array<number>(32).fill(0));
      continue;
    }
    validCands++;
    const slice = input.candidateFeatures.subarray(i * PHASE10_CANDIDATE_V2_DIM, (i + 1) * PHASE10_CANDIDATE_V2_DIM);
    const h1 = linear(slice, tensors.get('cand_fc1.weight')!, tensors.get('cand_fc1.bias')!, 32, 32).map((v) =>
      Math.max(0, v),
    );
    candEmb.push(
      linear(h1, tensors.get('cand_fc2.weight')!, tensors.get('cand_fc2.bias')!, 32, 32).map((v) => Math.max(0, v)),
    );
  }
  const candMean = new Array<number>(32).fill(0);
  const candMax = new Array<number>(32).fill(-Infinity);
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!input.candidateMask[i]) continue;
    for (let c = 0; c < 32; c++) {
      candMean[c] = candMean[c]! + candEmb[i]![c]! / validCands;
      candMax[c] = Math.max(candMax[c]!, candEmb[i]![c]!);
    }
  }

  // Graph branch
  const graphMean = new Array<number>(16).fill(0);
  let validGraphs = 0;
  for (let i = 0; i < PHASE10_GRAPH_NEIGHBORS; i++) {
    if (!input.graphMask[i]) continue;
    validGraphs++;
    const slice = input.graphNeighbors.subarray(i * PHASE10_GRAPH_NEIGHBOR_DIM, (i + 1) * PHASE10_GRAPH_NEIGHBOR_DIM);
    const h1 = linear(slice, tensors.get('graph_fc1.weight')!, tensors.get('graph_fc1.bias')!, 8, 16).map((v) =>
      Math.max(0, v),
    );
    const h2 = linear(h1, tensors.get('graph_fc2.weight')!, tensors.get('graph_fc2.bias')!, 16, 16).map((v) =>
      Math.max(0, v),
    );
    for (let c = 0; c < 16; c++) graphMean[c] = graphMean[c]! + h2[c]!;
  }
  if (validGraphs > 0) {
    for (let c = 0; c < 16; c++) graphMean[c] = graphMean[c]! / validGraphs;
  }

  const ctxIn = [...input.globalFeatures, ...spatialEmb, ...candMean, ...candMax, ...graphMean, ...input.graphSummary];
  const H = PHASE10_SPATIAL_POLICY_V2_SCHEMA.gruHiddenDim;
  const gruIn = linear(ctxIn, tensors.get('ctx_fc.weight')!, tensors.get('ctx_fc.bias')!, ctxIn.length, H).map((v) =>
    Math.max(0, v),
  );
  const gi = linear(gruIn, tensors.get('gru.weight_ih')!, tensors.get('gru.bias_ih')!, H, 3 * H);
  const gh = linear(hPrev, tensors.get('gru.weight_hh')!, tensors.get('gru.bias_hh')!, H, 3 * H);
  const hNext = new Float64Array(H);
  for (let j = 0; j < H; j++) {
    const r = 1 / (1 + Math.exp(-(gi[j]! + gh[j]!)));
    const z = 1 / (1 + Math.exp(-(gi[H + j]! + gh[H + j]!)));
    const n = Math.tanh(gi[2 * H + j]! + r * gh[2 * H + j]!);
    hNext[j] = (1 - z) * n + z * hPrev[j]!;
  }

  const logits: number[] = [];
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!input.candidateMask[i]) {
      logits.push(PHASE10_MASKED_LOGIT);
      continue;
    }
    const sIn = [...candEmb[i]!, ...hNext, ...spatialEmb];
    const sHid = linear(sIn, tensors.get('score_fc1.weight')!, tensors.get('score_fc1.bias')!, sIn.length, 32).map(
      (v) => Math.max(0, v),
    );
    logits.push(linear(sHid, tensors.get('score_fc2.weight')!, tensors.get('score_fc2.bias')!, 32, 1)[0]!);
  }
  return { logits, hNext };
}

function makeSpatialBundle(seed: number, metadata: Record<string, unknown>) {
  const b = makeBundle(
    PHASE10_SPATIAL_POLICY_V2_SCHEMA.architecture,
    PHASE10_SPATIAL_POLICY_V2_SCHEMA.modelId,
    PHASE10_SPATIAL_POLICY_V2_TENSORS,
    (_name, _k, rng) => (rng() - 0.5) * 0.2,
    metadata,
    seed,
  );
  b.manifest.featureVersion = PHASE10_SPATIAL_V2_VERSION;
  return b;
}

function makeSpatialInput(rng: () => number, graphActive: boolean): SpatialPolicyInput {
  const spatialPatch = new Float32Array(PHASE10_SPATIAL_PATCH_LEN);
  for (let k = 0; k < spatialPatch.length; k++) spatialPatch[k] = rng();
  const globalFeatures = new Float32Array(PHASE10_GLOBAL_DIM);
  for (let k = 0; k < globalFeatures.length; k++) globalFeatures[k] = (rng() - 0.5) * 2;
  const candidateFeatures = new Float32Array(PHASE10_CANDIDATE_SLOTS * PHASE10_CANDIDATE_V2_DIM);
  const candidateMask = new Uint8Array(PHASE10_CANDIDATE_SLOTS);
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    candidateMask[i] = rng() > 0.35 ? 1 : 0;
    const base = i * PHASE10_CANDIDATE_V2_DIM;
    candidateFeatures[base + (i % 10)] = 1;
    for (let d = 10; d < PHASE10_CANDIDATE_V2_DIM; d++) candidateFeatures[base + d] = (rng() - 0.5) * 2;
  }
  candidateMask[1] = 1;
  candidateMask[7] = 1;
  const graphNeighbors = new Float32Array(PHASE10_GRAPH_NEIGHBORS * PHASE10_GRAPH_NEIGHBOR_DIM);
  const graphMask = new Uint8Array(PHASE10_GRAPH_NEIGHBORS);
  if (graphActive) {
    for (let i = 0; i < PHASE10_GRAPH_NEIGHBORS; i++) {
      graphMask[i] = i < 3 ? 1 : 0;
      for (let d = 0; d < PHASE10_GRAPH_NEIGHBOR_DIM; d++) {
        graphNeighbors[i * PHASE10_GRAPH_NEIGHBOR_DIM + d] = (rng() - 0.5) * 2;
      }
    }
  }
  const graphSummary = new Float32Array(PHASE10_GRAPH_SUMMARY_DIM);
  for (let k = 0; k < graphSummary.length; k++) graphSummary[k] = rng();
  return {
    spatialPatch,
    globalFeatures,
    candidateFeatures,
    candidateMask,
    graphNeighbors,
    graphMask,
    graphSummary,
  };
}

describe('brain/ml Phase 12A Spatial Policy v2 parity, equivariance, and fail-closed invariants', () => {
  test('matches float64 reference across recurrent steps, repeats bit-identically, and isolates missions on reset', () => {
    const meta = {
      actionSetVersion: PHASE10_SPATIAL_POLICY_V2_SCHEMA.actionSetVersion,
      gates: { sim: 'passed', real: 'pending' },
    };
    const { manifest, weights, rawTensors } = makeSpatialBundle(1201, meta);
    const model = unwrap(loadPhase10SpatialPolicy(manifest, weights, { requireSimGate: true }));
    expect(model.weightBytes).toBeLessThanOrEqual(PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES);
    expect(model.parameterCount).toBe(45_037);
    expect(model.weightBytes).toBe(45_037 * 4);

    const rng = createRng(777);
    const steps = [makeSpatialInput(rng, false), makeSpatialInput(rng, true), makeSpatialInput(rng, true)];

    const state = createSpatialPolicyState();
    let hRef: Float64Array = new Float64Array(PHASE10_SPATIAL_POLICY_V2_SCHEMA.gruHiddenDim);
    const mission1Logits: Float32Array[] = [];

    for (const input of steps) {
      const logitsBuf = new Float32Array(PHASE10_CANDIDATE_SLOTS);
      const res = unwrap(stepPhase10SpatialPolicy(model, input, state, logitsBuf));
      expect(input.candidateMask[res.action]).toBe(1);
      const ref = refSpatialPolicyV2Step(rawTensors, input, hRef);
      hRef = ref.hNext;
      for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
        if (input.candidateMask[i] === 0) {
          expect(logitsBuf[i]).toBe(PHASE10_MASKED_LOGIT);
        } else {
          const rel = Math.abs(logitsBuf[i]! - ref.logits[i]!) / Math.max(1, Math.abs(ref.logits[i]!));
          expect(rel).toBeLessThanOrEqual(1e-4);
        }
      }
      mission1Logits.push(logitsBuf);
    }
    expect(state.stepCount).toBe(3);

    // Resetting between missions yields bit-identical logits and zero bleed from mission 1.
    resetSpatialPolicyState(state);
    expect(state.stepCount).toBe(0);
    for (let s = 0; s < steps.length; s++) {
      const out = new Float32Array(PHASE10_CANDIDATE_SLOTS);
      unwrap(stepPhase10SpatialPolicy(model, steps[s]!, state, out));
      expect(new Uint8Array(out.buffer)).toEqual(new Uint8Array(mission1Logits[s]!.slice().buffer));
    }
  });

  test('is strictly slot-permutation equivariant when swapping valid candidate slots', () => {
    const meta = {
      actionSetVersion: PHASE10_SPATIAL_POLICY_V2_SCHEMA.actionSetVersion,
      gates: { sim: 'passed', real: 'pending' },
    };
    const { manifest, weights } = makeSpatialBundle(1202, meta);
    const model = unwrap(loadPhase10SpatialPolicy(manifest, weights));
    const rng = createRng(31415);
    const orig = makeSpatialInput(rng, true);

    // Swap two valid slots (1 and 7) in candidateFeatures and candidateMask.
    const slotA = 1;
    const slotB = 7;
    const swappedFeatures = orig.candidateFeatures.slice();
    const swappedMask = orig.candidateMask.slice();
    const sliceA = orig.candidateFeatures.slice(slotA * PHASE10_CANDIDATE_V2_DIM, (slotA + 1) * PHASE10_CANDIDATE_V2_DIM);
    const sliceB = orig.candidateFeatures.slice(slotB * PHASE10_CANDIDATE_V2_DIM, (slotB + 1) * PHASE10_CANDIDATE_V2_DIM);
    swappedFeatures.set(sliceB, slotA * PHASE10_CANDIDATE_V2_DIM);
    swappedFeatures.set(sliceA, slotB * PHASE10_CANDIDATE_V2_DIM);
    swappedMask[slotA] = orig.candidateMask[slotB]!;
    swappedMask[slotB] = orig.candidateMask[slotA]!;
    const swapped: SpatialPolicyInput = {
      ...orig,
      candidateFeatures: swappedFeatures,
      candidateMask: swappedMask,
    };

    const stateOrig = createSpatialPolicyState();
    const stateSwapped = createSpatialPolicyState();
    const logitsOrig = new Float32Array(PHASE10_CANDIDATE_SLOTS);
    const logitsSwapped = new Float32Array(PHASE10_CANDIDATE_SLOTS);
    const rOrig = unwrap(stepPhase10SpatialPolicy(model, orig, stateOrig, logitsOrig));
    const rSwapped = unwrap(stepPhase10SpatialPolicy(model, swapped, stateSwapped, logitsSwapped));

    expect(logitsSwapped[slotA]).toBe(logitsOrig[slotB]);
    expect(logitsSwapped[slotB]).toBe(logitsOrig[slotA]);
    for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
      if (i !== slotA && i !== slotB) expect(logitsSwapped[i]).toBe(logitsOrig[i]);
    }
    const expectedAction =
      rOrig.action === slotA ? slotB : rOrig.action === slotB ? slotA : rOrig.action;
    expect(rSwapped.action).toBe(expectedAction);
  });

  test('fails closed on bad version, overlapping offsets, budget/NaN violations, and guarantees ±pi & negative-coord patch consistency', () => {
    const meta = {
      actionSetVersion: PHASE10_SPATIAL_POLICY_V2_SCHEMA.actionSetVersion,
      gates: { sim: 'passed', real: 'pending' },
    };
    const { manifest, weights } = makeSpatialBundle(1203, meta);

    // Wrong featureVersion & wrong architecture & real gate pending rejected.
    expect(loadPhase10SpatialPolicy({ ...manifest, featureVersion: 1 }, weights).ok).toBe(false);
    expect(loadPhase10SpatialPolicy({ ...manifest, architecture: PHASE10_POLICY_SCHEMA.architecture }, weights).ok).toBe(false);
    expect(loadPhase10SpatialPolicy(manifest, weights, { requireRealGate: true }).ok).toBe(false);

    // Overlapping tensor offsets rejected even with matching sha256/byteLength.
    const tensors = (manifest.tensors as { offsetBytes: number; byteLength: number }[]).map((t) => ({ ...t }));
    tensors[1]!.offsetBytes = 0;
    expect(loadPhase10SpatialPolicy({ ...manifest, tensors }, weights).ok).toBe(false);

    // Weight budget > 500 KB rejected.
    const oversized = new Uint8Array(PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES + 4);
    expect(loadPhase10SpatialPolicy(manifest, oversized).ok).toBe(false);

    // NaN weight rejected even when manifest sha256 matches corrupted bytes.
    const nanBytes = weights.slice();
    new DataView(nanBytes.buffer).setFloat32(0, Number.NaN, true);
    const nanManifest = {
      ...manifest,
      weights: { ...(manifest.weights as Record<string, unknown>), sha256: sha256Hex(nanBytes) },
    };
    expect(loadPhase10SpatialPolicy(nanManifest, nanBytes).ok).toBe(false);

    // Runtime NaN input or empty mask never corrupts hidden state.
    const model = unwrap(loadPhase10SpatialPolicy(manifest, weights));
    const rng = createRng(55);
    const validInput = makeSpatialInput(rng, true);
    const state = createSpatialPolicyState();
    unwrap(stepPhase10SpatialPolicy(model, validInput, state));
    const hiddenSnapshot = state.hidden.slice();
    const countSnapshot = state.stepCount;

    const badPatch = validInput.spatialPatch.slice();
    badPatch[42] = Number.NaN;
    expect(stepPhase10SpatialPolicy(model, { ...validInput, spatialPatch: badPatch }, state).ok).toBe(false);
    expect(
      stepPhase10SpatialPolicy(
        model,
        { ...validInput, candidateMask: new Uint8Array(PHASE10_CANDIDATE_SLOTS) },
        state,
      ).ok,
    ).toBe(false);
    expect(new Uint8Array(state.hidden.buffer)).toEqual(new Uint8Array(hiddenSnapshot.buffer));
    expect(state.stepCount).toBe(countSnapshot);

    // Log-ETA compression & uncertainty flags.
    expect(encodeLogEta(0)).toBe(0);
    expect(encodeLogEta(180)).toBe(1);
    expect(encodeLogEta(60)).toBeLessThan(encodeLogEta(180));
    expect(encodeLogEta(60)).toBeGreaterThan(0.7);
    expect(encodeLogEtaWithFlags(240, false, 180)).toEqual({ etaLog: 1, etaSaturated: 1, etaUncertain: 0 });
    expect(encodeLogEtaWithFlags(Number.NaN, true, 180)).toEqual({ etaLog: 1, etaSaturated: 1, etaUncertain: 1 });

    // Negative-coordinate quantization tie-breaking & ±pi patch extraction bit-identity.
    expect(quantizeWorldToCell(0.30, 0.10)).toBe(3);
    expect(quantizeWorldToCell(-0.30, 0.10)).toBe(-3);
    expect(quantizeWorldToCell(-0.10, 0.10)).toBe(-1);
    expect(quantizeWorldToCell(-0.05, 0.10)).toBe(-1);
    expect(Object.is(quantizeWorldToCell(-0, 0.10), 0)).toBe(true);

    // Single thin 5 cm wall at negative coordinates (-0.30..-0.25, -0.10..-0.05) -> fine cell (-6, -2).
    const sampleOccupancy = (gx: number, gy: number) => {
      if (gx === -6 && gy === -2) return { occupied: 0.9, free: 0, observed: true };
      if (gx >= -10 && gx <= 10 && gy >= -10 && gy <= 10) return { occupied: 0, free: 1, observed: true };
      return { occupied: 0, free: 0, observed: false };
    };
    const common = {
      nowMs: 120_000,
      orientation: 'robot' as const,
      sampleOccupancy,
      visits: [{ x: -0.25, y: -0.05, timestampMs: 120_000 }],
      contactsOrFailures: [
        { x: -0.25, y: -0.05, strength: 0.4 },
        { x: -0.25, y: -0.05, strength: 0.4 },
      ],
    };
    const patchPosPi = unwrap(extractSpatialPatchV2({ ...common, pose: { x: -0.2, y: -0.1, theta: Math.PI } }));
    const patchNegPi = unwrap(extractSpatialPatchV2({ ...common, pose: { x: -0.2, y: -0.1, theta: -Math.PI } }));
    expect(new Uint8Array(patchNegPi.buffer)).toEqual(new Uint8Array(patchPosPi.buffer));

    // Conservative max occupancy preserves the single 5 cm wall cell inside the 10 cm mixed cell!
    let sawMixedThinWall = false;
    for (let idx = 0; idx < PHASE10_SPATIAL_GRID_SIZE * PHASE10_SPATIAL_GRID_SIZE; idx++) {
      const b = idx * PHASE10_SPATIAL_CHANNELS;
      if (patchPosPi[b]! >= 0.89 && patchPosPi[b + 1]! > 0.5 && patchPosPi[b + 1]! < 1) {
        sawMixedThinWall = true;
      }
    }
    expect(sawMixedThinWall).toBe(true);
  });
});
