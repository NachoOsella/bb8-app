import { err, ok, type Result } from '../shared/result';
import type { ProtocolError } from './commands';
import { ACCEL_SCALE, GYRO_SCALE, QUATERNION_SCALE, STREAM_MASK, STREAM_MASK2 } from './constants';

export type StreamingField = keyof typeof STREAM_MASK | keyof typeof STREAM_MASK2;
export type SensorSample = Readonly<Partial<Record<StreamingField, number>>>;

const MASK_FIELDS = Object.keys(STREAM_MASK) as (keyof typeof STREAM_MASK)[];
const MASK2_FIELDS = Object.keys(STREAM_MASK2) as (keyof typeof STREAM_MASK2)[];

export function fieldsForMasks(mask: number, mask2: number): StreamingField[] {
  return [
    ...MASK_FIELDS.filter(field => (mask & STREAM_MASK[field]) !== 0),
    ...MASK2_FIELDS.filter(field => (mask2 & STREAM_MASK2[field]) !== 0),
  ];
}

export function decodeStreamingSample(data: Uint8Array, fields: readonly StreamingField[]): Result<SensorSample, ProtocolError> {
  const expected = fields.length * Int16Array.BYTES_PER_ELEMENT;
  if (data.length !== expected) return err({ kind: 'invalid-length', expected, actual: data.length });

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sample: Partial<Record<StreamingField, number>> = {};
  fields.forEach((field, i) => {
    const value = view.getInt16(i * Int16Array.BYTES_PER_ELEMENT);
    switch (field) {
      case 'ax': case 'ay': case 'az': sample[field] = value / ACCEL_SCALE; break;
      case 'gx': case 'gy': case 'gz': sample[field] = value * GYRO_SCALE; break;
      case 'qx': case 'qy': case 'qz': case 'qw': sample[field] = value / QUATERNION_SCALE; break;
      default: sample[field] = value;
    }
  });
  return ok(sample);
}
