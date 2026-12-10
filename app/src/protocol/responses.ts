import { err, ok, type Result } from '../shared/result';
import type { ProtocolError } from './commands';
import { OPTION_FLAGS_DATA_LENGTH, POWER_STATE_DATA_LENGTH, VERSIONS_DATA_LENGTH, VOLTAGE_SCALE } from './constants';

// doc 04 §4.1: eight firmware version bytes, kept as reported by the robot.
export type VersionsInfo = {
  bytes: readonly [number, number, number, number, number, number, number, number];
};

export type PowerState = {
  recordVersion: number;
  state: number;
  voltageRaw: number;
  voltage: number;
  charges: number;
  secondsSinceCharge: number;
};

export function parseVersions(data: Uint8Array): Result<VersionsInfo, ProtocolError> {
  if (data.length !== VERSIONS_DATA_LENGTH) {
    return err({ kind: 'invalid-length', expected: VERSIONS_DATA_LENGTH, actual: data.length });
  }
  return ok({ bytes: [data[0]!, data[1]!, data[2]!, data[3]!, data[4]!, data[5]!, data[6]!, data[7]!] });
}

export function parsePowerState(data: Uint8Array): Result<PowerState, ProtocolError> {
  if (data.length !== POWER_STATE_DATA_LENGTH) {
    return err({ kind: 'invalid-length', expected: POWER_STATE_DATA_LENGTH, actual: data.length });
  }
  // doc 04 §4.1: >2B3H, with voltage in hundredths of a volt.
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const voltageRaw = view.getUint16(2);
  return ok({
    recordVersion: view.getUint8(0),
    state: view.getUint8(1),
    voltageRaw,
    voltage: voltageRaw / VOLTAGE_SCALE,
    charges: view.getUint16(4),
    secondsSinceCharge: view.getUint16(6),
  });
}

// doc 04 §4.2 [S8]: option flags are a big-endian u32.
export function parseOptionFlags(data: Uint8Array): Result<number, ProtocolError> {
  if (data.length !== OPTION_FLAGS_DATA_LENGTH) {
    return err({ kind: 'invalid-length', expected: OPTION_FLAGS_DATA_LENGTH, actual: data.length });
  }
  return ok(new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0));
}
