import { expect, test } from 'bun:test';
import { parseAsyncMessage } from './async';
import { ASYNC_COLLISION, ASYNC_STREAMING, DEFAULT_STREAM_MASK, DEFAULT_STREAM_MASK2 } from './constants';
import { fieldsForMasks } from './streaming';

test('default streaming decodes signed values in descending MASK and MASK2 order', () => {
  const bytes = Uint8Array.of(0, 0xff, 0xa6, 0xf0, 0, 0x08, 0, 0xf8, 0, 0xff, 0x9c, 0, 0x64, 0xff, 0x06, 0x01, 0xf4);
  const fields = fieldsForMasks(DEFAULT_STREAM_MASK, DEFAULT_STREAM_MASK2);
  expect(parseAsyncMessage({ kind: 'async', id: ASYNC_STREAMING, data: bytes.subarray(1) }, fields)).toEqual({
    ok: true,
    value: { kind: 'sample', sample: {
      yaw: -90, ax: -1, ay: 0.5, az: -0.5, locatorX: -100, locatorY: 100, vx: -250, vy: 500,
    } },
  });
});

test('collision decodes negative accelerations and magnitudes without sign-extending robot time', () => {
  const bytes = Uint8Array.of(0, 0xf0, 0, 0x08, 0, 0xf8, 0, 3, 0xff, 0x9c, 0xfe, 0xd4, 55, 0x80, 0, 0, 9);
  expect(parseAsyncMessage({ kind: 'async', id: ASYNC_COLLISION, data: bytes.subarray(1) }, [])).toEqual({
    ok: true,
    value: { kind: 'collision', collision: {
      ax: -1, ay: 0.5, az: -0.5, axes: 3, magX: -100, magY: -300, speed: 55, robotTs: 0x80000009,
    } },
  });
});
