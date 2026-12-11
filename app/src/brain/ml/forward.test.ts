import { describe, expect, test } from 'bun:test';
import { createDynamicsEstimator, createExplorePolicy, createMapCompleter, decodeModelBundle, type ModelBundle } from './index';

// Critical Phase 9 test (doc 12, doc 18 §2.1): the pure-TypeScript forward pass reproduces the
// PyTorch reference vectors written by tools/ml/common/reference.py, and repeats bit-identically.
const ARTIFACTS = `${import.meta.dir}/../../../../tools/ml/artifacts`;
type Reference = { modelSha256: string; cases: { input: number[]; output: number[] }[] };
type Forward = (input: Float32Array, output: Float32Array) => void;

const MODELS: { id: string; build: (bundle: ModelBundle) => Forward }[] = [
  { id: 'map-completer', build: (bundle) => unwrap(createMapCompleter(bundle)).forward },
  { id: 'explore-policy', build: (bundle) => unwrap(createExplorePolicy(bundle)).forward },
  { id: 'dynamics-estimator', build: (bundle) => unwrap(createDynamicsEstimator(bundle)).forward },
];

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

describe('brain/ml forward vs PyTorch reference', () => {
  for (const { id, build } of MODELS) {
    test(id, async () => {
      const file = (name: string) => Bun.file(`${ARTIFACTS}/${id}/${name}`);
      const manifest: unknown = await file('manifest.json').json();
      const weights = new Uint8Array(await file('weights.bin').arrayBuffer());
      const reference = (await file('reference.json').json()) as Reference;

      const bundle = unwrap(decodeModelBundle(manifest, weights));
      expect(bundle.manifest.weights.sha256).toBe(reference.modelSha256);
      const forward = build(bundle);
      expect(reference.cases.length).toBe(2);
      for (const { input, output } of reference.cases) {
        const first = new Float32Array(output.length);
        const second = new Float32Array(output.length);
        forward(Float32Array.from(input), first);
        forward(Float32Array.from(input), second);
        let worst = 0;
        for (let k = 0; k < output.length; k++) {
          worst = Math.max(worst, Math.abs(first[k]! - output[k]!) / Math.max(1, Math.abs(output[k]!)));
        }
        expect(worst).toBeLessThanOrEqual(1e-4);
        expect(new Uint8Array(second.buffer)).toEqual(new Uint8Array(first.buffer));
      }

      const corrupted = weights.slice();
      corrupted[corrupted.length >> 1]! ^= 1;
      expect(decodeModelBundle(manifest, corrupted).ok).toBe(false);
    });
  }
});
