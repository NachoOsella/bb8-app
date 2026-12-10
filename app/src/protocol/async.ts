import { err, ok, type Result } from '../shared/result';
import type { AsyncPacket } from './collector';
import type { ProtocolError } from './commands';
import {
  ACCEL_SCALE, ASYNC_COLLISION, ASYNC_DID_SLEEP, ASYNC_POWER, ASYNC_STREAMING, ASYNC_WILL_SLEEP,
  COLLISION_DATA_LENGTH,
} from './constants';
import { decodeStreamingSample, type SensorSample, type StreamingField } from './streaming';

export type CollisionData = {
  ax: number; ay: number; az: number;
  axes: number; magX: number; magY: number; speed: number; robotTs: number;
};

export type AsyncMessage =
  | { kind: 'power'; state: number }
  | { kind: 'sample'; sample: SensorSample }
  | { kind: 'collision'; collision: CollisionData }
  | { kind: 'will-sleep' }
  | { kind: 'did-sleep' };

export function parseAsyncMessage(
  { id, data }: AsyncPacket, streamingFields: readonly StreamingField[],
): Result<AsyncMessage | null, ProtocolError> {
  switch (id) {
    case ASYNC_POWER:
      if (data.length !== 1) return err({ kind: 'invalid-length', expected: 1, actual: data.length });
      return ok({ kind: 'power', state: data[0]! });
    case ASYNC_STREAMING: {
      const sample = decodeStreamingSample(data, streamingFields);
      return sample.ok ? ok({ kind: 'sample', sample: sample.value }) : sample;
    }
    case ASYNC_COLLISION: {
      if (data.length !== COLLISION_DATA_LENGTH) {
        return err({ kind: 'invalid-length', expected: COLLISION_DATA_LENGTH, actual: data.length });
      }
      // doc 04 §8.3: >3h B 2h B L
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      return ok({ kind: 'collision', collision: {
        ax: view.getInt16(0) / ACCEL_SCALE,
        ay: view.getInt16(2) / ACCEL_SCALE,
        az: view.getInt16(4) / ACCEL_SCALE,
        axes: view.getUint8(6),
        magX: view.getInt16(7),
        magY: view.getInt16(9),
        speed: view.getUint8(11),
        robotTs: view.getUint32(12),
      } });
    }
    case ASYNC_WILL_SLEEP: return ok({ kind: 'will-sleep' });
    case ASYNC_DID_SLEEP: return ok({ kind: 'did-sleep' });
    default: return ok(null);
  }
}
