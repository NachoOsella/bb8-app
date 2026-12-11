import { err, ok, type Result } from '../../shared/result';
import { sha256Hex } from '../../shared/sha256';
import {
  MODEL_FORMAT, MODEL_FORMAT_VERSION, SUPPORTED_ARCHITECTURES,
  type ModelBundle, type ModelManifest, type TensorSpec,
} from './types';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Validates a parsed manifest.json against weights.bin and decodes every tensor.
 * Checks schema and versions, supported architecture, contiguous non-overlapping offsets covering
 * the whole file, float32 sizes, SHA-256 and finiteness. Decoding is explicitly little-endian.
 */
export function decodeModelBundle(manifest: unknown, weights: Uint8Array): Result<ModelBundle, string> {
  const parsed = parseManifest(manifest);
  if (!parsed.ok) return parsed;
  const m = parsed.value;
  if (weights.length !== m.weights.byteLength) {
    return err(`weights.bin has ${weights.length} bytes, manifest says ${m.weights.byteLength}`);
  }
  const digest = sha256Hex(weights);
  if (digest !== m.weights.sha256) return err(`weights sha256 mismatch: ${digest} != ${m.weights.sha256}`);

  const view = new DataView(weights.buffer, weights.byteOffset, weights.byteLength);
  const tensors = new Map<string, Float32Array>();
  for (const spec of m.tensors) {
    const values = new Float32Array(spec.byteLength / 4);
    for (let k = 0; k < values.length; k++) {
      const value = view.getFloat32(spec.offsetBytes + 4 * k, true);
      if (!Number.isFinite(value)) return err(`non-finite weight in ${spec.name}[${k}]`);
      values[k] = value;
    }
    tensors.set(spec.name, values);
  }
  return ok({ manifest: m, tensors });
}

function parseManifest(value: unknown): Result<ModelManifest, string> {
  if (!isObject(value)) return err('manifest is not an object');
  if (value.format !== MODEL_FORMAT) return err(`unsupported format ${String(value.format)}`);
  if (value.formatVersion !== MODEL_FORMAT_VERSION) return err(`unsupported formatVersion ${String(value.formatVersion)}`);
  if (!isNonEmptyString(value.modelId)) return err('modelId missing');
  if (!isNonEmptyString(value.modelVersion)) return err('modelVersion missing');
  if (typeof value.architecture !== 'string' || !SUPPORTED_ARCHITECTURES.includes(value.architecture)) {
    return err(`unsupported architecture ${String(value.architecture)}`);
  }
  if (!isNonNegativeInt(value.featureVersion) || value.featureVersion < 1) return err('featureVersion invalid');
  const w = value.weights;
  if (!isObject(w)) return err('weights missing');
  if (!isNonEmptyString(w.file)) return err('weights.file missing');
  if (w.byteOrder !== 'little-endian') return err(`unsupported byteOrder ${String(w.byteOrder)}`);
  if (!isNonNegativeInt(w.byteLength)) return err('weights.byteLength invalid');
  if (typeof w.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(w.sha256)) return err('weights.sha256 invalid');
  if (value.metadata !== undefined && !isObject(value.metadata)) return err('metadata is not an object');
  if (!Array.isArray(value.tensors) || value.tensors.length === 0) return err('tensors missing');

  const tensors: TensorSpec[] = [];
  const names = new Set<string>();
  let expectedOffset = 0;
  for (const [index, t] of (value.tensors as unknown[]).entries()) {
    if (!isObject(t)) return err(`tensor ${index} is not an object`);
    if (!isNonEmptyString(t.name) || names.has(t.name)) return err(`tensor ${index} has a missing or duplicate name`);
    if (t.dtype !== 'float32') return err(`tensor ${t.name} has unsupported dtype ${String(t.dtype)}`);
    if (!Array.isArray(t.shape) || t.shape.length === 0 || !t.shape.every((d) => isNonNegativeInt(d) && d > 0)) {
      return err(`tensor ${t.name} has an invalid shape`);
    }
    const shape = t.shape as number[];
    const count = shape.reduce((a, b) => a * b, 1);
    if (!isNonNegativeInt(t.offsetBytes) || !isNonNegativeInt(t.byteLength)) return err(`tensor ${t.name} has invalid offsets`);
    if (t.byteLength !== 4 * count) return err(`tensor ${t.name} byteLength ${t.byteLength} != 4*${count}`);
    // Contiguous, in order, non-overlapping: each tensor starts where the previous ended.
    if (t.offsetBytes !== expectedOffset) return err(`tensor ${t.name} offset ${t.offsetBytes} != ${expectedOffset}`);
    expectedOffset += t.byteLength;
    if (expectedOffset > w.byteLength) return err(`tensor ${t.name} extends past weights.byteLength`);
    names.add(t.name);
    tensors.push({ name: t.name, shape: [...shape], dtype: 'float32', offsetBytes: t.offsetBytes, byteLength: t.byteLength });
  }
  if (expectedOffset !== w.byteLength) return err(`tensors cover ${expectedOffset} of ${w.byteLength} bytes`);

  return ok({
    format: MODEL_FORMAT,
    formatVersion: MODEL_FORMAT_VERSION,
    modelId: value.modelId,
    modelVersion: value.modelVersion,
    architecture: value.architecture,
    featureVersion: value.featureVersion,
    weights: { file: w.file, byteOrder: 'little-endian', byteLength: w.byteLength, sha256: w.sha256 },
    tensors,
    ...(value.metadata === undefined ? {} : { metadata: value.metadata }),
  });
}

/** Checks that the bundle holds exactly the named tensors with the given shapes. */
export function checkTensorShapes(
  bundle: ModelBundle, expected: readonly (readonly [string, readonly number[]])[],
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
