import {
  ACCEL_SCALE, ASYNC_COLLISION, ASYNC_STREAMING, COLLISION_DATA_LENGTH, GYRO_SCALE,
  INCOMING_HEADER_SIZE, MAX_INT16, MIN_INT16, QUATERNION_SCALE, SOP1, SOP2_ASYNC, checksum,
  type CollisionData, type SensorSample, type StreamingField,
} from '../protocol';

function asyncPacket(id: number, dataBytes: number): { bytes: Uint8Array; data: DataView } {
  const bytes = new Uint8Array(INCOMING_HEADER_SIZE + dataBytes + 1);
  bytes.set([SOP1, SOP2_ASYNC, id]);
  new DataView(bytes.buffer).setUint16(3, dataBytes + 1); // doc 04 §3.3
  return { bytes, data: new DataView(bytes.buffer, INCOMING_HEADER_SIZE, dataBytes) };
}

function finish(bytes: Uint8Array): Uint8Array {
  bytes[bytes.length - 1] = checksum(bytes, 2, bytes.length - 1);
  return bytes;
}

export function signed16(value: number): number {
  return Math.max(MIN_INT16, Math.min(MAX_INT16, Math.round(value))) + 0;
}

export function encodeSample(sample: SensorSample, fields: readonly StreamingField[]): Uint8Array {
  const { bytes, data } = asyncPacket(ASYNC_STREAMING, fields.length * Int16Array.BYTES_PER_ELEMENT);
  fields.forEach((field, i) => {
    let value = sample[field] ?? 0;
    switch (field) {
      case 'ax': case 'ay': case 'az': value *= ACCEL_SCALE; break;
      case 'gx': case 'gy': case 'gz': value /= GYRO_SCALE; break;
      case 'qx': case 'qy': case 'qz': case 'qw': value *= QUATERNION_SCALE; break;
    }
    data.setInt16(i * Int16Array.BYTES_PER_ELEMENT, signed16(value));
  });
  return finish(bytes);
}

export function encodeCollision(collision: CollisionData): Uint8Array {
  const { bytes, data } = asyncPacket(ASYNC_COLLISION, COLLISION_DATA_LENGTH);
  // doc 04 §8.3: >3h B 2h B L
  data.setInt16(0, signed16(collision.ax * ACCEL_SCALE));
  data.setInt16(2, signed16(collision.ay * ACCEL_SCALE));
  data.setInt16(4, signed16(collision.az * ACCEL_SCALE));
  data.setUint8(6, collision.axes);
  data.setInt16(7, signed16(collision.magX));
  data.setInt16(9, signed16(collision.magY));
  data.setUint8(11, collision.speed);
  data.setUint32(12, collision.robotTs);
  return finish(bytes);
}
