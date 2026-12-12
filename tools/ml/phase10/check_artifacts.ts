/**
 * Verify exported Phase 10 model artifacts against pure-TypeScript inference and PyTorch reference.json.
 *
 * Usage (from repository root):
 *   bun tools/ml/phase10/check_artifacts.ts <artifact_dir> [--require-sim-gate] [--require-real-gate] [--allow-untrained]
 */
import { resolve } from 'node:path';
import {
  PHASE10_MAP_V2_SCHEMA,
  PHASE10_POLICY_SCHEMA,
  PHASE10_SPATIAL_POLICY_V2_SCHEMA,
} from '../../../app/src/shared/phase10';
import {
  createPhase10MapCompleter,
  createPhase10Policy,
  createSpatialPolicyState,
  decodePhase10Bundle,
  loadPhase10SpatialPolicy,
  resetSpatialPolicyState,
  type Phase10GateOptions,
} from '../../../app/src/brain/ml/phase10Index';

type PolicyRefStep = { features: number[]; mask: number[]; logits: number[]; action: number };
type PolicyRef = { architecture: string; modelSha256: string; cases: { steps: PolicyRefStep[] }[] };
type MapV2Ref = { architecture: string; modelSha256: string; cases: { input: number[]; output: number[] }[] };
type SpatialRefStep = {
  spatialPatch: number[];
  globalFeatures: number[];
  candidateFeatures: number[];
  candidateMask: number[];
  graphNeighbors: number[];
  graphMask: number[];
  graphSummary: number[];
  logits: number[];
  action: number;
};
type SpatialRef = { architecture: string; modelSha256: string; cases: { steps: SpatialRefStep[] }[] };

const TOLERANCE = 1e-4;

function fail(msg: string): never {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

async function checkDir(dir: string, options: Phase10GateOptions): Promise<void> {
  const base = resolve(dir);
  const manifestFile = Bun.file(resolve(base, 'manifest.json'));
  const weightsFile = Bun.file(resolve(base, 'weights.bin'));
  const refFile = Bun.file(resolve(base, 'reference.json'));
  if (!(await manifestFile.exists()) || !(await weightsFile.exists())) {
    fail(`${dir}: missing manifest.json or weights.bin`);
  }
  const manifest: unknown = await manifestFile.json();
  const weights = new Uint8Array(await weightsFile.arrayBuffer());
  if ((manifest as { architecture?: unknown }).architecture === PHASE10_SPATIAL_POLICY_V2_SCHEMA.architecture) {
    await checkSpatialV2(dir, manifest, weights, refFile, options);
    return;
  }
  const bundleRes = decodePhase10Bundle(manifest, weights);
  if (!bundleRes.ok) fail(`${dir}: ${bundleRes.error}`);
  const bundle = bundleRes.value;

  // Verify 1-bit corruption is refused.
  const flipped = weights.slice();
  flipped[flipped.length >> 1]! ^= 1;
  if (decodePhase10Bundle(manifest, flipped).ok) {
    fail(`${dir}: corrupted weights unexpectedly passed SHA-256 verification`);
  }

  const hasRef = await refFile.exists();
  if (bundle.manifest.architecture === PHASE10_POLICY_SCHEMA.architecture) {
    const modelRes = createPhase10Policy(bundle, options);
    if (!modelRes.ok) fail(`${dir}: ${modelRes.error}`);
    const model = modelRes.value;
    let worstRel = 0;
    let latencyMs = 0;
    if (hasRef) {
      const ref = (await refFile.json()) as PolicyRef;
      if (ref.modelSha256 !== bundle.manifest.weights.sha256) fail(`${dir}: reference.json sha256 mismatch`);
      const logits = new Float32Array(PHASE10_POLICY_SCHEMA.candidateSlots);
      const t0 = performance.now();
      let totalSteps = 0;
      for (const c of ref.cases) {
        model.reset();
        const firstPass: Float32Array[] = [];
        for (const s of c.steps) {
          const res = model.step(Float32Array.from(s.features), Uint8Array.from(s.mask), logits);
          if (!res.ok) fail(`${dir}: policy step failed: ${res.error}`);
          if (res.value !== s.action) fail(`${dir}: action ${res.value} != reference ${s.action}`);
          for (let i = 0; i < logits.length; i++) {
            const rel = Math.abs(logits[i]! - s.logits[i]!) / Math.max(1, Math.abs(s.logits[i]!));
            if (rel > worstRel) worstRel = rel;
          }
          firstPass.push(logits.slice());
          totalSteps++;
        }
        // Repeat after reset and assert bit-identical logits.
        model.reset();
        for (let idx = 0; idx < c.steps.length; idx++) {
          const s = c.steps[idx]!;
          const res = model.step(Float32Array.from(s.features), Uint8Array.from(s.mask), logits);
          if (!res.ok) fail(`${dir}: repeat step failed: ${res.error}`);
          const a = new Uint8Array(logits.buffer);
          const b = new Uint8Array(firstPass[idx]!.buffer);
          for (let k = 0; k < a.length; k++) {
            if (a[k] !== b[k]) fail(`${dir}: non-deterministic output after reset`);
          }
        }
      }
      latencyMs = (performance.now() - t0) / Math.max(1, totalSteps * 2);
      if (worstRel > TOLERANCE) fail(`${dir}: max relative error ${worstRel} > ${TOLERANCE}`);
    }
    console.log(JSON.stringify({
      artifact: dir,
      architecture: bundle.manifest.architecture,
      modelVersion: bundle.manifest.modelVersion,
      sha256: bundle.manifest.weights.sha256,
      weightBytes: bundle.manifest.weights.byteLength,
      parameters: model.parameterCount,
      workspaceBytes: model.workspaceBytes,
      referenceChecked: hasRef,
      maxRelError: worstRel,
      meanStepMs: Number(latencyMs.toFixed(4)),
    }, null, 2));
    return;
  }

  if (bundle.manifest.architecture === PHASE10_MAP_V2_SCHEMA.architecture) {
    const modelRes = createPhase10MapCompleter(bundle, options);
    if (!modelRes.ok) fail(`${dir}: ${modelRes.error}`);
    const model = modelRes.value;
    let worstRel = 0;
    let latencyMs = 0;
    if (hasRef) {
      const ref = (await refFile.json()) as MapV2Ref;
      if (ref.modelSha256 !== bundle.manifest.weights.sha256) fail(`${dir}: reference.json sha256 mismatch`);
      const out1 = new Float32Array(PHASE10_MAP_V2_SCHEMA.size * PHASE10_MAP_V2_SCHEMA.size * PHASE10_MAP_V2_SCHEMA.outputChannels);
      const out2 = new Float32Array(out1.length);
      const t0 = performance.now();
      for (const c of ref.cases) {
        const inp = Float32Array.from(c.input);
        const r1 = model.forward(inp, out1);
        const r2 = model.forward(inp, out2);
        if (!r1.ok || !r2.ok) fail(`${dir}: map v2 forward failed`);
        const b1 = new Uint8Array(out1.buffer);
        const b2 = new Uint8Array(out2.buffer);
        for (let k = 0; k < b1.length; k++) {
          if (b1[k] !== b2[k]) fail(`${dir}: non-deterministic map v2 output`);
        }
        for (let k = 0; k < out1.length; k++) {
          const rel = Math.abs(out1[k]! - c.output[k]!) / Math.max(1, Math.abs(c.output[k]!));
          if (rel > worstRel) worstRel = rel;
        }
      }
      latencyMs = (performance.now() - t0) / Math.max(1, ref.cases.length * 2);
      if (worstRel > TOLERANCE) fail(`${dir}: max relative error ${worstRel} > ${TOLERANCE}`);
    }
    console.log(JSON.stringify({
      artifact: dir,
      architecture: bundle.manifest.architecture,
      modelVersion: bundle.manifest.modelVersion,
      sha256: bundle.manifest.weights.sha256,
      weightBytes: bundle.manifest.weights.byteLength,
      parameters: model.parameterCount,
      workspaceBytes: model.workspaceBytes,
      wallTemperature: model.wallTemperature,
      referenceChecked: hasRef,
      maxRelError: worstRel,
      meanForwardMs: Number(latencyMs.toFixed(2)),
    }, null, 2));
    return;
  }

  fail(`${dir}: unsupported architecture ${bundle.manifest.architecture}`);
}

/** Spatial Policy v2: SHA-256 refusal, TS vs PyTorch reference logits, and reset determinism. */
async function checkSpatialV2(
  dir: string,
  manifest: unknown,
  weights: Uint8Array,
  refFile: ReturnType<typeof Bun.file>,
  options: Phase10GateOptions,
): Promise<void> {
  const modelRes = loadPhase10SpatialPolicy(manifest, weights, options);
  if (!modelRes.ok) fail(`${dir}: ${modelRes.error}`);
  const model = modelRes.value;
  const flipped = weights.slice();
  flipped[flipped.length >> 1]! ^= 1;
  if (loadPhase10SpatialPolicy(manifest, flipped, options).ok) {
    fail(`${dir}: corrupted weights unexpectedly passed SHA-256 verification`);
  }
  const hasRef = await refFile.exists();
  let worstRel = 0;
  let latencyMs = 0;
  if (hasRef) {
    const ref = (await refFile.json()) as SpatialRef;
    if (ref.modelSha256 !== model.manifest.weights.sha256) fail(`${dir}: reference.json sha256 mismatch`);
    const state = createSpatialPolicyState();
    const logits = new Float32Array(PHASE10_SPATIAL_POLICY_V2_SCHEMA.candidateSlots);
    const inputs = ref.cases.map(c => c.steps.map(s => ({
      spatialPatch: Float32Array.from(s.spatialPatch),
      globalFeatures: Float32Array.from(s.globalFeatures),
      candidateFeatures: Float32Array.from(s.candidateFeatures),
      candidateMask: Uint8Array.from(s.candidateMask),
      graphNeighbors: Float32Array.from(s.graphNeighbors),
      graphMask: Uint8Array.from(s.graphMask),
      graphSummary: Float32Array.from(s.graphSummary),
    })));
    let totalSteps = 0;
    const t0 = performance.now();
    for (const [ci, c] of ref.cases.entries()) {
      const firstPass: Float32Array[] = [];
      for (const pass of [0, 1]) {
        resetSpatialPolicyState(state);
        for (const [si, s] of c.steps.entries()) {
          const res = model.step(inputs[ci]![si]!, state, logits);
          if (!res.ok) fail(`${dir}: spatial v2 step failed: ${res.error}`);
          totalSteps++;
          if (pass === 0) {
            if (res.value.action !== s.action) fail(`${dir}: action ${res.value.action} != reference ${s.action}`);
            for (let i = 0; i < logits.length; i++) {
              if (s.candidateMask[i] !== 1) continue;
              const rel = Math.abs(logits[i]! - s.logits[i]!) / Math.max(1, Math.abs(s.logits[i]!));
              if (rel > worstRel) worstRel = rel;
            }
            firstPass.push(logits.slice());
          } else if (!Buffer.from(logits.buffer).equals(Buffer.from(firstPass[si]!.buffer))) {
            fail(`${dir}: non-deterministic spatial v2 output after reset`);
          }
        }
      }
    }
    latencyMs = (performance.now() - t0) / Math.max(1, totalSteps);
    if (worstRel > TOLERANCE) fail(`${dir}: max relative error ${worstRel} > ${TOLERANCE}`);
  }
  console.log(JSON.stringify({
    artifact: dir,
    architecture: model.manifest.architecture,
    modelVersion: model.manifest.modelVersion,
    sha256: model.manifest.weights.sha256,
    weightBytes: model.weightBytes,
    parameters: model.parameterCount,
    workspaceBytes: model.workspaceBytes,
    patchOrientation: model.manifest.metadata?.patchOrientation ?? null,
    referenceChecked: hasRef,
    maxRelError: worstRel,
    meanStepMs: Number(latencyMs.toFixed(4)),
  }, null, 2));
}

const args = process.argv.slice(2);
const options: Phase10GateOptions = {
  allowUntrained: args.includes('--allow-untrained'),
  requireSimGate: args.includes('--require-sim-gate'),
  requireRealGate: args.includes('--require-real-gate'),
};
const dirs = args.filter((a) => !a.startsWith('--'));
if (dirs.length === 0) {
  console.error('Usage: bun tools/ml/phase10/check_artifacts.ts <artifact_dir> [--require-sim-gate] [--require-real-gate] [--allow-untrained]');
  process.exit(2);
}
for (const d of dirs) await checkDir(d, options);
