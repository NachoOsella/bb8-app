import { err, ok, type Result } from '../shared/result';
import {
  BYTE_MASK, CID_GET_POWER_STATE, CID_GET_VERSIONS, CID_PING, CID_ROLL,
  CID_CONFIGURE_COLLISION, CID_CONFIGURE_LOCATOR, CID_ENABLE_POWER_NOTIFICATIONS, CID_SET_DATA_STREAMING,
  CID_SET_BACK_LED, CID_SET_HEADING, CID_SET_INACTIVITY_TIMEOUT, CID_SET_MAIN_LED, DID_CORE, DID_SPHERO,
  CID_GET_PERSISTENT_OPTIONS, CID_SET_MOTION_TIMEOUT, CID_SET_PERSISTENT_OPTIONS, CID_SET_TEMPORARY_OPTIONS,
  LOCATOR_CONFIG_DATA_LENGTH, MAX_INT16, MAX_UINT32, MIN_INT16, STREAM_CONFIG_DATA_LENGTH,
  INACTIVITY_TIMEOUT_SECONDS, MAX_HEADING_DEG, MAX_UINT16, ROLL_FORWARD, ROLL_MODE_CALIBRATE,
  ROLL_MODE_GO, ROLL_MODE_STOP, ROLL_REVERSE, SOP2_NO_RESPONSE, SOP2_RESPONSE, CID_SET_ROTATION_RATE,
} from './constants';
import { buildCommand } from './packet';

export type Rgb = { r: number; g: number; b: number };

export type ProtocolError =
  | { kind: 'invalid-parameter'; field: string; value: number }
  | { kind: 'invalid-length'; expected: number; actual: number };

type CommandResult = Result<Uint8Array, ProtocolError>;

function inRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function invalid(field: string, value: number): CommandResult {
  return err({ kind: 'invalid-parameter', field, value });
}

function coreCommand(seq: number, cid: number, data?: readonly number[]): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  return ok(buildCommand({ did: DID_CORE, cid, seq, data }));
}

export function buildPing(seq: number): CommandResult {
  return coreCommand(seq, CID_PING);
}

export function buildGetVersions(seq: number): CommandResult {
  return coreCommand(seq, CID_GET_VERSIONS);
}

export function buildGetPowerState(seq: number): CommandResult {
  return coreCommand(seq, CID_GET_POWER_STATE);
}

export function buildSetInactivityTimeout(seq: number, seconds: number): CommandResult {
  if (!inRange(seconds, INACTIVITY_TIMEOUT_SECONDS, MAX_UINT16)) return invalid('seconds', seconds);
  return coreCommand(seq, CID_SET_INACTIVITY_TIMEOUT, [seconds >>> 8, seconds & BYTE_MASK]);
}

export type StreamingConfig = { n: number; m: number; mask: number; pcnt: number; mask2: number };
export type CollisionConfig = { meth: number; xt: number; xspd: number; yt: number; yspd: number; dead: number };
export type LocatorConfig = { flags: number; x: number; y: number; yawTare: number };

export function buildEnablePowerNotifications(seq: number, enabled: boolean): CommandResult {
  return coreCommand(seq, CID_ENABLE_POWER_NOTIFICATIONS, [Number(enabled)]);
}

export function buildSetDataStreaming(seq: number, { n, m, mask, pcnt, mask2 }: StreamingConfig): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(n, 1, MAX_UINT16)) return invalid('n', n);
  if (!inRange(m, 1, MAX_UINT16)) return invalid('m', m);
  if (!inRange(mask, 0, MAX_UINT32)) return invalid('mask', mask);
  if (!inRange(pcnt, 0, BYTE_MASK)) return invalid('pcnt', pcnt);
  if (!inRange(mask2, 0, MAX_UINT32)) return invalid('mask2', mask2);

  const data = new Uint8Array(STREAM_CONFIG_DATA_LENGTH);
  const view = new DataView(data.buffer);
  view.setUint16(0, n);
  view.setUint16(2, m);
  view.setUint32(4, mask);
  view.setUint8(8, pcnt);
  view.setUint32(9, mask2);
  return ok(buildCommand({ did: DID_SPHERO, cid: CID_SET_DATA_STREAMING, seq, data }));
}

export function buildConfigureCollision(seq: number, { meth, xt, xspd, yt, yspd, dead }: CollisionConfig): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(meth, 0, 1)) return invalid('meth', meth);
  for (const [field, value] of Object.entries({ xt, xspd, yt, yspd, dead })) {
    if (!inRange(value, 0, BYTE_MASK)) return invalid(field, value);
  }
  return ok(buildCommand({ did: DID_SPHERO, cid: CID_CONFIGURE_COLLISION, seq, data: [meth, xt, xspd, yt, yspd, dead] }));
}

export function buildConfigureLocator(seq: number, { flags, x, y, yawTare }: LocatorConfig): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(flags, 0, BYTE_MASK)) return invalid('flags', flags);
  if (!inRange(x, MIN_INT16, MAX_INT16)) return invalid('x', x);
  if (!inRange(y, MIN_INT16, MAX_INT16)) return invalid('y', y);
  if (!inRange(yawTare, MIN_INT16, MAX_INT16)) return invalid('yawTare', yawTare);

  const data = new Uint8Array(LOCATOR_CONFIG_DATA_LENGTH);
  const view = new DataView(data.buffer);
  view.setUint8(0, flags);
  view.setInt16(1, x);
  view.setInt16(3, y);
  view.setInt16(5, yawTare);
  return ok(buildCommand({ did: DID_SPHERO, cid: CID_CONFIGURE_LOCATOR, seq, data }));
}

export function buildSetMainLed(seq: number, { r, g, b }: Rgb): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(r, 0, BYTE_MASK)) return invalid('r', r);
  if (!inRange(g, 0, BYTE_MASK)) return invalid('g', g);
  if (!inRange(b, 0, BYTE_MASK)) return invalid('b', b);
  return ok(buildCommand({ did: DID_SPHERO, cid: CID_SET_MAIN_LED, seq, data: [r, g, b] }));
}

export function buildSetHeading(seq: number, headingDeg: number): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(headingDeg, 0, MAX_HEADING_DEG)) return invalid('headingDeg', headingDeg);
  return ok(buildCommand({
    did: DID_SPHERO, cid: CID_SET_HEADING, seq, data: [headingDeg >>> 8, headingDeg & BYTE_MASK],
  }));
}

export function buildSetRotationRate(seq: number, rate: number): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(rate, 0, BYTE_MASK)) return invalid('rate', rate);
  return ok(buildCommand({ did: DID_SPHERO, cid: CID_SET_ROTATION_RATE, seq, data: [rate] }));
}

export function buildSetBackLed(seq: number, brightness: number): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(brightness, 0, BYTE_MASK)) return invalid('brightness', brightness);
  return ok(buildCommand({ did: DID_SPHERO, cid: CID_SET_BACK_LED, seq, data: [brightness] }));
}

export function buildRoll(
  seq: number, speed: number, headingDeg: number, mode: number = ROLL_MODE_GO,
  reverse: number = ROLL_FORWARD, sop2: typeof SOP2_RESPONSE | typeof SOP2_NO_RESPONSE = SOP2_NO_RESPONSE,
): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(speed, 0, BYTE_MASK)) return invalid('speed', speed);
  if (!inRange(headingDeg, 0, MAX_HEADING_DEG)) return invalid('headingDeg', headingDeg);
  if (!inRange(mode, ROLL_MODE_STOP, ROLL_MODE_CALIBRATE)) return invalid('mode', mode);
  if (!inRange(reverse, ROLL_FORWARD, ROLL_REVERSE)) return invalid('reverse', reverse);

  return ok(buildCommand({
    did: DID_SPHERO, cid: CID_ROLL, seq, sop2,
    data: [speed, headingDeg >>> 8, headingDeg & BYTE_MASK, mode, reverse],
  }));
}

export function buildStop(seq: number, headingDeg: number): CommandResult {
  return buildRoll(seq, 0, headingDeg, ROLL_MODE_STOP);
}

// doc 04 §4.2 [S8], D6: the robot stops on its own once rolls stop arriving for this long.
export function buildSetMotionTimeout(seq: number, timeoutMs: number): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(timeoutMs, 1, MAX_UINT16)) return invalid('timeoutMs', timeoutMs);
  return ok(buildCommand({
    did: DID_SPHERO, cid: CID_SET_MOTION_TIMEOUT, seq, data: [timeoutMs >>> 8, timeoutMs & BYTE_MASK],
  }));
}

export function buildGetPersistentOptions(seq: number): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  return ok(buildCommand({ did: DID_SPHERO, cid: CID_GET_PERSISTENT_OPTIONS, seq }));
}

// Writes the robot's config block: send only when a bit actually changes.
export function buildSetPersistentOptions(seq: number, flags: number): CommandResult {
  return optionFlags(seq, CID_SET_PERSISTENT_OPTIONS, flags);
}

export function buildSetTemporaryOptions(seq: number, flags: number): CommandResult {
  return optionFlags(seq, CID_SET_TEMPORARY_OPTIONS, flags);
}

function optionFlags(seq: number, cid: number, flags: number): CommandResult {
  if (!inRange(seq, 0, BYTE_MASK)) return invalid('seq', seq);
  if (!inRange(flags, 0, MAX_UINT32)) return invalid('flags', flags);
  const data = new Uint8Array(4);
  new DataView(data.buffer).setUint32(0, flags);
  return ok(buildCommand({ did: DID_SPHERO, cid, seq, data }));
}
