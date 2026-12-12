// One synchronous process per training worker. A callback suspends the live episode while Python decides.
// Observation v2 (Spatial Policy v2): set BB8_PHASE10_OBS=v2 or send {"obs":"v2"} on reset (optional
// "orientation": "robot" (default) or "world" selects the patch frame). Decision
// frames then carry `obsV2`, the packed observation as base64 little-endian float32
// (SPATIAL_V2_PACKED_LAYOUT in app/src/brain/autonomy/spatialObservationV2.ts), built by the same
// pure TypeScript builder the app uses.
import { readSync, writeSync } from 'node:fs';
import { isSplit } from '../common/rooms';
import { offlineMap } from './models';
import { mission, type Frame } from './mission';

// Commands are still JSON lines. Retain unread bytes when a pipe read spans commands.
const input = Buffer.alloc(8192);
let buffered = 0;
function read() {
  for (;;) {
    const end = input.subarray(0, buffered).indexOf(10);
    if (end >= 0) {
      const line = input.toString('utf8', 0, end);
      input.copyWithin(0, end + 1, buffered);
      buffered -= end + 1;
      return JSON.parse(line);
    }
    if (buffered >= 4096) throw new Error('Command too long');
    const n = readSync(0, input, buffered, input.length - buffered, null);
    if (!n) process.exit(0);
    buffered += n;
  }
}
function write(bytes: Buffer) {
  let pos = 0;
  while (pos < bytes.length) pos += writeSync(1, bytes, pos, bytes.length - pos);
}
const binary = process.env.BB8_PHASE10_BINARY === '1';
function reply(frame: Frame) {
  const { obsV2, ...rest } = frame;
  const packed = obsV2 && Buffer.from(obsV2.buffer, obsV2.byteOffset, obsV2.byteLength);
  const payload = packed
    ? { ...rest, obsV2: binary ? packed.length : packed.toString('base64') }
    : rest;
  write(Buffer.from(JSON.stringify(payload) + '\n'));
  if (binary && packed) write(packed);
}
const map = process.env.BB8_PHASE10_MAP ? offlineMap(process.env.BB8_PHASE10_MAP) : undefined;
const obsV2Default = process.env.BB8_PHASE10_OBS === 'v2';
for (;;) {
  const req = read();
  if (req.cmd !== 'reset' || !isSplit(req.split)) throw new Error('Expected reset with train, val or test split');
  if (req.obs !== undefined && req.obs !== 'v1' && req.obs !== 'v2') throw new Error('Expected obs v1 or v2');
  if (req.orientation !== undefined && req.orientation !== 'robot' && req.orientation !== 'world') {
    throw new Error('Expected orientation robot or world');
  }
  const v2 = req.obs === 'v2' || (req.obs === undefined && obsV2Default);
  const observationV2 = v2 && req.orientation ? (req.orientation as 'robot' | 'world') : v2;
  reply(mission(req, { map, observationV2, maxTutorBranches: req.tutorBudget, lookahead: req.teacher === true || process.env.BB8_TEACHER === '1', choose: frame => {
    reply(frame);
    const step = read();
    if (step.cmd !== 'step' || !Number.isInteger(step.action) || !frame.mask[step.action]) {
      console.error('Expected a legal step action');
      process.exit(1);
    }
    return step.action;
  } }));
}
