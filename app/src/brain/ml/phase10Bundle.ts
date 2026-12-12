// Phase 10 model artifact decoding, schema/version/SHA-256 verification, and fail-closed gates.
// Self-contained under app/src/brain/ml/phase10* so shipped v1 files stay untouched.

import { PHASE10_MAP_V2_SCHEMA, PHASE10_POLICY_SCHEMA } from '../../shared/phase10';
import { err, ok, type Result } from '../../shared/result';
import { sha256Hex } from '../../shared/sha256';

export const PHASE10_MODEL_FORMAT = 'bb8-ml-model';
export const PHASE10_MODEL_FORMAT_VERSION = 1;

export const PHASE10_SUPPORTED_ARCHITECTURES = [
  PHASE10_POLICY_SCHEMA.architecture,
  PHASE10_MAP_V2_SCHEMA.architecture,
] as const;

export type Phase10Architecture = (typeof PHASE10_SUPPORTED_ARCHITECTURES)[number];
export type Phase10GateStatus = 'passed' | 'failed' | 'pending';

export type Phase10TensorSpec = {
  readonly name: string;
  readonly shape: readonly number[];
  readonly dtype: 'float32';
  readonly offsetBytes: number;
  readonly byteLength: number;
};

export type Phase10ModelManifest = {
  readonly format: typeof PHASE10_MODEL_FORMAT;
  readonly formatVersion: typeof PHASE10_MODEL_FORMAT_VERSION;
  readonly modelId: string;
  readonly modelVersion: string;
  readonly architecture: Phase10Architecture;
  readonly featureVersion: number;
  readonly weights: {
    readonly file: string;
    readonly byteOrder: 'little-endian';
    readonly byteLength: number;
    readonly sha256: string;
  };
  readonly tensors: readonly Phase10TensorSpec[];
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type Phase10ModelBundle = {
  readonly manifest: Phase10ModelManifest;
  readonly tensors: ReadonlyMap<string, Float32Array>;
};

export type Phase10GateOptions = {
  /** Rejects metadata.untrained === true unless explicitly allowed (offline tests only). */
  readonly allowUntrained?: boolean;
  /** When true, requires metadata.gates.sim === 'passed' (fail-closed). */
  readonly requireSimGate?: boolean;
  /** When true, requires metadata.gates.real === 'passed' (fail-closed). */
  readonly requireRealGate?: boolean;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isGateStatus = (value: unknown): value is Phase10GateStatus =>
  value === 'passed' || value === 'failed' || value === 'pending';

function isSupportedArchitecture(value: unknown): value is Phase10Architecture {
  return typeof value === 'string' && (PHASE10_SUPPORTED_ARCHITECTURES as readonly string[]).includes(value);
}

/**
 * Validates a Phase 10 manifest.json against weights.bin and decodes all Float32 tensors.
 * Enforces format, version, architecture, contiguous non-overlapping offsets covering the full
 * weights file, exact byte lengths, SHA-256 integrity, and weight finiteness.
 */
export function decodePhase10Bundle(manifest: unknown, weights: Uint8Array): Result<Phase10ModelBundle, string> {
  const parsed = parsePhase10Manifest(manifest);
  if (!parsed.ok) return parsed;
  const m = parsed.value;
  if (weights.length !== m.weights.byteLength) {
    return err(`weights.bin has ${weights.length} bytes, manifest says ${m.weights.byteLength}`);
  }
  const digest = sha256Hex(weights);
  if (digest !== m.weights.sha256) {
    return err(`weights sha256 mismatch: ${digest} != ${m.weights.sha256}`);
  }

  const view = new DataView(weights.buffer, weights.byteOffset, weights.byteLength);
  const tensors = new Map<string, Float32Array>();
  for (const spec of m.tensors) {
    const count = spec.byteLength / 4;
    const values = new Float32Array(count);
    for (let k = 0; k < count; k++) {
      const v = view.getFloat32(spec.offsetBytes + 4 * k, true);
      if (!Number.isFinite(v)) return err(`non-finite weight in ${spec.name}[${k}]`);
      values[k] = v;
    }
    tensors.set(spec.name, values);
  }
  return ok({ manifest: m, tensors });
}

function parsePhase10Manifest(value: unknown): Result<Phase10ModelManifest, string> {
  if (!isObject(value)) return err('manifest is not an object');
  if (value.format !== PHASE10_MODEL_FORMAT) return err(`unsupported format ${String(value.format)}`);
  if (value.formatVersion !== PHASE10_MODEL_FORMAT_VERSION) {
    return err(`unsupported formatVersion ${String(value.formatVersion)}`);
  }
  if (!isNonEmptyString(value.modelId)) return err('modelId missing');
  if (!isNonEmptyString(value.modelVersion)) return err('modelVersion missing');
  if (!isSupportedArchitecture(value.architecture)) {
    return err(`unsupported Phase 10 architecture ${String(value.architecture)}`);
  }
  if (!isNonNegativeInt(value.featureVersion) || value.featureVersion < 1) {
    return err('featureVersion invalid');
  }
  const w = value.weights;
  if (!isObject(w)) return err('weights missing');
  if (!isNonEmptyString(w.file)) return err('weights.file missing');
  if (w.byteOrder !== 'little-endian') return err(`unsupported byteOrder ${String(w.byteOrder)}`);
  if (!isNonNegativeInt(w.byteLength)) return err('weights.byteLength invalid');
  if (typeof w.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(w.sha256)) {
    return err('weights.sha256 invalid');
  }
  if (value.metadata !== undefined && !isObject(value.metadata)) {
    return err('metadata is not an object');
  }
  if (!Array.isArray(value.tensors) || value.tensors.length === 0) return err('tensors missing');

  const tensors: Phase10TensorSpec[] = [];
  const names = new Set<string>();
  let expectedOffset = 0;
  for (const [index, t] of (value.tensors as unknown[]).entries()) {
    if (!isObject(t)) return err(`tensor ${index} is not an object`);
    if (!isNonEmptyString(t.name) || names.has(t.name)) {
      return err(`tensor ${index} has a missing or duplicate name`);
    }
    if (t.dtype !== 'float32') return err(`tensor ${t.name} has unsupported dtype ${String(t.dtype)}`);
    if (!Array.isArray(t.shape) || t.shape.length === 0 || !t.shape.every((d) => isNonNegativeInt(d) && d > 0)) {
      return err(`tensor ${t.name} has an invalid shape`);
    }
    const shape = t.shape as number[];
    const count = shape.reduce((a, b) => a * b, 1);
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(4 * count)) {
      return err(`tensor ${t.name} size overflow`);
    }
    if (!isNonNegativeInt(t.offsetBytes) || !isNonNegativeInt(t.byteLength)) {
      return err(`tensor ${t.name} has invalid offsets`);
    }
    if (t.byteLength !== 4 * count) {
      return err(`tensor ${t.name} byteLength ${t.byteLength} != 4*${count}`);
    }
    if (t.offsetBytes !== expectedOffset) {
      return err(`tensor ${t.name} offset ${t.offsetBytes} != ${expectedOffset}`);
    }
    expectedOffset += t.byteLength;
    if (expectedOffset > w.byteLength) return err(`tensor ${t.name} extends past weights.byteLength`);
    names.add(t.name);
    tensors.push({
      name: t.name,
      shape: [...shape],
      dtype: 'float32',
      offsetBytes: t.offsetBytes,
      byteLength: t.byteLength,
    });
  }
  if (expectedOffset !== w.byteLength) {
    return err(`tensors cover ${expectedOffset} of ${w.byteLength} bytes`);
  }

  return ok({
    format: PHASE10_MODEL_FORMAT,
    formatVersion: PHASE10_MODEL_FORMAT_VERSION,
    modelId: value.modelId,
    modelVersion: value.modelVersion,
    architecture: value.architecture,
    featureVersion: value.featureVersion,
    weights: {
      file: w.file,
      byteOrder: 'little-endian',
      byteLength: w.byteLength,
      sha256: w.sha256,
    },
    tensors,
    ...(value.metadata === undefined ? {} : { metadata: value.metadata }),
  });
}

/** Verifies that the bundle contains exactly the expected tensor names and shapes in any order. */
export function checkPhase10TensorShapes(
  bundle: Phase10ModelBundle,
  expected: readonly (readonly [string, readonly number[]])[],
): Result<true, string> {
  if (bundle.manifest.tensors.length !== expected.length) {
    return err(`expected ${expected.length} tensors, manifest has ${bundle.manifest.tensors.length}`);
  }
  const specs = new Map(bundle.manifest.tensors.map((t) => [t.name, t]));
  for (const [name, shape] of expected) {
    const spec = specs.get(name);
    if (!spec || !bundle.tensors.has(name)) return err(`missing tensor ${name}`);
    if (spec.shape.length !== shape.length || spec.shape.some((d, i) => d !== shape[i])) {
      return err(`tensor ${name} has shape [${spec.shape.join(',')}], expected [${shape.join(',')}]`);
    }
  }
  return ok(true);
}

/**
 * Fail-closed gate check for Phase 10 models.
 * - Untrained artifacts are always refused unless `allowUntrained: true`.
 * - Gate metadata must be well-formed when sim or real gates are required; missing, `pending`,
 *   or `failed` gates fail closed.
 */
export function checkPhase10Gates(
  manifest: Phase10ModelManifest,
  options: Phase10GateOptions = {},
): Result<true, string> {
  const meta = manifest.metadata;
  if (!options.allowUntrained && meta?.untrained === true) {
    return err(`${manifest.modelId} is marked untrained`);
  }
  const gatesRaw = meta?.gates;
  if (gatesRaw !== undefined && !isObject(gatesRaw)) {
    return err(`${manifest.modelId} metadata.gates is not an object`);
  }
  const simGate = isObject(gatesRaw) ? gatesRaw.sim : undefined;
  const realGate = isObject(gatesRaw) ? gatesRaw.real : undefined;
  if (simGate !== undefined && !isGateStatus(simGate)) {
    return err(`${manifest.modelId} has invalid gates.sim=${String(simGate)}`);
  }
  if (realGate !== undefined && !isGateStatus(realGate)) {
    return err(`${manifest.modelId} has invalid gates.real=${String(realGate)}`);
  }
  if (options.requireSimGate && simGate !== 'passed') {
    return err(`${manifest.modelId} simulator gate not passed (${String(simGate ?? 'missing')})`);
  }
  if (options.requireRealGate && realGate !== 'passed') {
    return err(`${manifest.modelId} real-robot gate not passed (${String(realGate ?? 'missing')})`);
  }
  return ok(true);
}
