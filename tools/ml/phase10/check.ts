// CI smoke test for the actual JSONL interface. No Python, optimization, model files or hardware.
import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import type { Phase10BridgeResponse } from '../../../app/src/shared/phase10';

const worker = Bun.spawn([process.execPath, resolve(import.meta.dir, 'bridge.ts')], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
const timer = setTimeout(() => worker.kill(), 45_000);
const write = (data: unknown) => { worker.stdin.write(JSON.stringify(data) + '\n'); worker.stdin.flush(); };
const reset = { cmd: 'reset', seed: 21, stage: 7, split: 'val' };
const traces: string[][] = [[], []];
let run = 0;
try {
  write(reset);
  let buffer = '';
  for await (const chunk of worker.stdout) {
    buffer += Buffer.from(chunk).toString();
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n');
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      const frame: Phase10BridgeResponse = JSON.parse(line);
      const { features, mask, teacher, privileged, dt, reward } = frame;
      assert.equal(features.length, 304);
      assert.equal(mask.length, 12);
      assert.equal(privileged.length, 8);
      assert.ok([...features, ...privileged, dt, reward].every(Number.isFinite));
      assert.ok(mask.every(v => v === 0 || v === 1));
      assert.ok(dt >= 0);
      traces[run]!.push(line);
      if (frame.done) {
        assert.ok(traces[run]!.length > 1, 'episode without a decision');
        if (++run === 2) worker.stdin.end();
        else write(reset);
      } else {
        assert.equal(mask[teacher], 1);
        write({ cmd: 'step', action: teacher });
      }
    }
  }
  assert.equal(await worker.exited, 0);
  assert.equal(run, 2);
  assert.deepEqual(traces[0], traces[1]);
  console.log('Phase 10 bridge: repeated episode matched across', traces[0]!.length - 1, 'decisions');
} finally {
  clearTimeout(timer);
  worker.kill();
}
