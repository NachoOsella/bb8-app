// One synchronous process per training worker. A callback suspends the live episode while Python decides.
import { readSync, writeSync } from 'node:fs';
import { isSplit } from '../common/rooms';
import { offlineMap } from './models';
import { mission, type Frame } from './mission';

function read() {
  const byte = Buffer.alloc(1);
  let line = '';
  while (readSync(0, byte, 0, 1, null)) {
    if (byte[0] === 10) return JSON.parse(line);
    if (line.length >= 4096) throw new Error('Command too long');
    line += String.fromCharCode(byte[0]!);
  }
  process.exit(0);
}
function reply(frame: Frame) {
  const bytes = Buffer.from(JSON.stringify(frame) + '\n');
  let pos = 0;
  while (pos < bytes.length) pos += writeSync(1, bytes, pos, bytes.length - pos);
}
const map = process.env.BB8_PHASE10_MAP ? offlineMap(process.env.BB8_PHASE10_MAP) : undefined;
for (;;) {
  const req = read();
  if (req.cmd !== 'reset' || !isSplit(req.split)) throw new Error('Expected reset with train, val or test split');
  reply(mission(req, { map, lookahead: req.teacher === true || process.env.BB8_TEACHER === '1', choose: frame => {
    reply(frame);
    const step = read();
    if (step.cmd !== 'step' || !Number.isInteger(step.action) || !frame.mask[step.action]) {
      console.error('Expected a legal step action');
      process.exit(1);
    }
    return step.action;
  } }));
}
