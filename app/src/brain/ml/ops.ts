// Deterministic Float32 layer operations (doc 18 §2.1). Activations are NHWC, row-major.
// Every op writes into caller-provided buffers and allocates nothing. Multiply-accumulates visit
// kernel Y, kernel X, input channel, then output channel in ascending order; partial sums live in
// the Float32 output buffer, so every step rounds to float32 the same way on every run.
// Weight layouts: conv [kY, kX, in, out]; depthwise [kY, kX, C, 1]; pointwise [1, 1, in, out]; dense [in, out].

/** Output size of a 3x3 convolution with zero padding 1 and the given stride. */
export const convOutSize = (size: number, stride: number): number => Math.floor((size + 2 - 3) / stride) + 1;

/**
 * One output row of a 3x3 depthwise convolution (zero padding 1, stride 1 or 2) with bias.
 * Writes outW*c values to `out` starting at index 0.
 */
export function depthwise3x3Row(
  input: Float32Array, h: number, w: number, c: number, stride: number,
  weight: Float32Array, bias: Float32Array, outY: number, out: Float32Array,
): void {
  const outW = convOutSize(w, stride);
  for (let ox = 0; ox < outW; ox++) {
    const o = ox * c;
    for (let ch = 0; ch < c; ch++) out[o + ch] = bias[ch]!;
    for (let ky = 0; ky < 3; ky++) {
      const iy = outY * stride + ky - 1;
      if (iy < 0 || iy >= h) continue;
      for (let kx = 0; kx < 3; kx++) {
        const ix = ox * stride + kx - 1;
        if (ix < 0 || ix >= w) continue;
        const inBase = (iy * w + ix) * c;
        const wBase = (ky * 3 + kx) * c;
        for (let ch = 0; ch < c; ch++) out[o + ch] = out[o + ch]! + input[inBase + ch]! * weight[wBase + ch]!;
      }
    }
  }
}

/** 1x1 convolution with bias over `pixels` consecutive pixels, written at `output[outOffset...]`. */
export function pointwise(
  input: Float32Array, pixels: number, cin: number, weight: Float32Array, bias: Float32Array,
  cout: number, output: Float32Array, outOffset: number,
): void {
  for (let p = 0; p < pixels; p++) {
    const i = p * cin;
    const o = outOffset + p * cout;
    for (let co = 0; co < cout; co++) output[o + co] = bias[co]!;
    for (let ci = 0; ci < cin; ci++) {
      const x = input[i + ci]!;
      const wBase = ci * cout;
      for (let co = 0; co < cout; co++) output[o + co] = output[o + co]! + x * weight[wBase + co]!;
    }
  }
}

/**
 * Separable block: depthwise 3x3 (pad 1, stride, bias) -> pointwise 1x1 (bias) -> ReLU.
 * Processed one output row at a time; `rowScratch` needs at least outW*cin floats.
 */
export function sepConvRelu(
  input: Float32Array, h: number, w: number, cin: number, stride: number,
  dwWeight: Float32Array, dwBias: Float32Array, pwWeight: Float32Array, pwBias: Float32Array,
  cout: number, output: Float32Array, rowScratch: Float32Array,
): void {
  const outH = convOutSize(h, stride);
  const outW = convOutSize(w, stride);
  for (let oy = 0; oy < outH; oy++) {
    depthwise3x3Row(input, h, w, cin, stride, dwWeight, dwBias, oy, rowScratch);
    pointwise(rowScratch, outW, cin, pwWeight, pwBias, cout, output, oy * outW * cout);
  }
  relu(output, outH * outW * cout);
}

/** Standard 3x3 convolution, zero padding 1, stride 1, with bias. */
export function conv3x3(
  input: Float32Array, h: number, w: number, cin: number,
  weight: Float32Array, bias: Float32Array, cout: number, output: Float32Array,
): void {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * cout;
      for (let co = 0; co < cout; co++) output[o + co] = bias[co]!;
      for (let ky = 0; ky < 3; ky++) {
        const iy = y + ky - 1;
        if (iy < 0 || iy >= h) continue;
        for (let kx = 0; kx < 3; kx++) {
          const ix = x + kx - 1;
          if (ix < 0 || ix >= w) continue;
          const inBase = (iy * w + ix) * cin;
          for (let ci = 0; ci < cin; ci++) {
            const v = input[inBase + ci]!;
            const wBase = ((ky * 3 + kx) * cin + ci) * cout;
            for (let co = 0; co < cout; co++) output[o + co] = output[o + co]! + v * weight[wBase + co]!;
          }
        }
      }
    }
  }
}

/** In-place ReLU over the first `length` values. */
export function relu(values: Float32Array, length: number): void {
  for (let k = 0; k < length; k++) if (values[k]! < 0) values[k] = 0;
}

/** 2x2 max pooling, stride 2, floor (an odd last row/column is dropped). */
export function maxPool2x2(input: Float32Array, h: number, w: number, c: number, output: Float32Array): void {
  const outH = Math.floor(h / 2);
  const outW = Math.floor(w / 2);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const o = (y * outW + x) * c;
      const a = ((2 * y) * w + 2 * x) * c;
      const b = a + c;
      const d = a + w * c;
      const e = d + c;
      for (let ch = 0; ch < c; ch++) {
        output[o + ch] = Math.max(input[a + ch]!, input[b + ch]!, input[d + ch]!, input[e + ch]!);
      }
    }
  }
}

/**
 * Nearest-neighbour upsampling x2 (out[y][x] = in[floor(y/2)][floor(x/2)]) written into channels
 * [channelOffset, channelOffset + c) of an output with `outChannels` channels: the first half of a concat.
 */
export function upsampleNearest2x(
  input: Float32Array, h: number, w: number, c: number,
  output: Float32Array, outChannels: number, channelOffset: number,
): void {
  const outW = 2 * w;
  for (let y = 0; y < 2 * h; y++) {
    for (let x = 0; x < outW; x++) {
      const i = ((y >> 1) * w + (x >> 1)) * c;
      const o = (y * outW + x) * outChannels + channelOffset;
      for (let ch = 0; ch < c; ch++) output[o + ch] = input[i + ch]!;
    }
  }
}

/** Channel concatenation: copies `input` (c channels) into channels [channelOffset, +c) of `output`. */
export function concatChannels(
  input: Float32Array, pixels: number, c: number,
  output: Float32Array, outChannels: number, channelOffset: number,
): void {
  for (let p = 0; p < pixels; p++) {
    const i = p * c;
    const o = p * outChannels + channelOffset;
    for (let ch = 0; ch < c; ch++) output[o + ch] = input[i + ch]!;
  }
}

/** Dense layer with bias: out[o] = b[o] + sum_i in[i] * w[i, o]. */
export function dense(
  input: Float32Array, inSize: number, weight: Float32Array, bias: Float32Array,
  outSize: number, output: Float32Array,
): void {
  for (let o = 0; o < outSize; o++) output[o] = bias[o]!;
  for (let i = 0; i < inSize; i++) {
    const x = input[i]!;
    const wBase = i * outSize;
    for (let o = 0; o < outSize; o++) output[o] = output[o]! + x * weight[wBase + o]!;
  }
}

/** In-place logistic sigmoid over the first `length` values. */
export function sigmoid(values: Float32Array, length: number): void {
  for (let k = 0; k < length; k++) values[k] = 1 / (1 + Math.exp(-values[k]!));
}
