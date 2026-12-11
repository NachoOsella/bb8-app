// Display-only prediction layer for Phase 9A (doc 18 §3, ADR-028). Holds the latest model crop of
// occupancy probabilities beside the SLAM map; it never reads or writes the ChunkedGrid.

export type PredictionMeta = { modelId: string; modelVersion: string; sha256: string; atMs: number };

export interface PredictedOccupancy {
  /** Predicted occupancy probability for map cell (i, j), or undefined when there is none. */
  probabilityAt(i: number, j: number): number | undefined;
  readonly revision: number;
}

// Feature channel 2 of featureVersion 1 is the observed mask (brain/map/mlFeatures.ts).
const FEATURE_CHANNELS = 3;
const OBSERVED_CHANNEL = 2;

export class PredictedLayer implements PredictedOccupancy {
  private readonly probabilities: Float32Array;
  /** 1 where the crop cell has a prediction (it was unobserved), else 0. */
  private readonly predicted: Uint8Array;
  private i0 = 0;
  private j0 = 0;
  private current: PredictionMeta | undefined;
  private rev = 0;

  constructor(readonly size = 64) {
    this.probabilities = new Float32Array(size * size);
    this.predicted = new Uint8Array(size * size);
  }

  get revision(): number {
    return this.rev;
  }

  get meta(): PredictionMeta | undefined {
    return this.current;
  }

  /**
   * Replaces the layer with a crop at origin (i0, j0). `probabilities` is size*size (index r*size+c),
   * `features` the model input (size*size*3); observed cells get no prediction. Returns false and
   * clears the layer if any probability is non-finite or outside [0, 1].
   */
  update(i0: number, j0: number, probabilities: Float32Array, features: Float32Array, meta: PredictionMeta): boolean {
    const cells = this.size * this.size;
    if (probabilities.length !== cells || features.length !== cells * FEATURE_CHANNELS
      || !Number.isInteger(i0) || !Number.isInteger(j0)) {
      this.clear();
      return false;
    }
    for (let k = 0; k < cells; k++) {
      const p = probabilities[k]!;
      if (!(p >= 0 && p <= 1)) {
        this.clear();
        return false;
      }
    }
    for (let k = 0; k < cells; k++) {
      const unobserved = features[k * FEATURE_CHANNELS + OBSERVED_CHANNEL] === 0;
      this.predicted[k] = unobserved ? 1 : 0;
      this.probabilities[k] = unobserved ? probabilities[k]! : 0;
    }
    this.i0 = i0;
    this.j0 = j0;
    this.current = { ...meta };
    this.rev++;
    return true;
  }

  clear(): void {
    this.predicted.fill(0);
    this.probabilities.fill(0);
    this.current = undefined;
    this.rev++;
  }

  probabilityAt(i: number, j: number): number | undefined {
    if (!this.current) return undefined;
    const c = i - this.i0;
    const r = j - this.j0;
    if (c < 0 || r < 0 || c >= this.size || r >= this.size) return undefined;
    const k = r * this.size + c;
    return this.predicted[k] === 1 ? this.probabilities[k] : undefined;
  }

  /** Visits every predicted cell with probability >= minProbability, in crop row-major order. */
  forEachPredicted(minProbability: number, visit: (i: number, j: number, p: number) => void): void {
    if (!this.current) return;
    for (let r = 0; r < this.size; r++) {
      for (let c = 0; c < this.size; c++) {
        const k = r * this.size + c;
        const p = this.probabilities[k]!;
        if (this.predicted[k] === 1 && p >= minProbability) visit(this.i0 + c, this.j0 + r, p);
      }
    }
  }
}
