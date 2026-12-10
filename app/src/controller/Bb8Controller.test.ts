import { expect, test } from 'bun:test';
import {
  ASYNC_DID_SLEEP, CID_GET_POWER_STATE, CID_ROLL, CID_SET_MAIN_LED, DID_CORE, DID_SPHERO,
  ROLL_MODE_GO, ROLL_MODE_STOP, SOP1, SOP2_ASYNC, checksum,
} from '../protocol';
import { FakeTransport } from '../transport/testing/FakeTransport';
import { Bb8Controller } from './Bb8Controller';
import type { Scheduler, TimerHandle } from './types';

class FakeClock implements Scheduler {
  private time = 0;
  private nextId = 0;
  private readonly timers = new Map<TimerHandle, { at: number; callback: () => void }>();

  now = (): number => this.time;

  setTimeout = (callback: () => void, delayMs: number): TimerHandle => {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.time + delayMs, callback });
    return id;
  };

  clearTimeout = (id: TimerHandle): void => { this.timers.delete(id); };

  setInterval(callback: () => void, delayMs: number): TimerHandle {
    const id = ++this.nextId;
    const tick = () => {
      this.timers.set(id, { at: this.time + delayMs, callback: tick });
      callback();
    };
    this.timers.set(id, { at: this.time + delayMs, callback: tick });
    return id;
  }

  clearInterval = this.clearTimeout;

  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    // Drain transport continuations before advancing to the next virtual timer.
    await Bun.sleep(0);
    for (;;) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      this.time = timer.at;
      this.timers.delete(id);
      timer.callback();
      await Bun.sleep(0);
    }
    this.time = end;
  }
}

async function readyController(drop: (did: number, cid: number) => boolean = () => false) {
  const clock = new FakeClock();
  const transport = new FakeTransport({
    schedule: clock.setTimeout,
    respond: ({ did, cid }) => drop(did, cid) ? null : undefined,
  });
  const controller = new Bb8Controller(transport, clock);
  const connected = controller.connect('BB-test');
  await clock.advance(1300);
  expect(await connected).toEqual({ ok: true, value: undefined });
  transport.commands.length = 0;
  return { controller, transport, clock };
}

const red = { r: 255, g: 0, b: 0 };

test('stop jumps queued writes and clears roll without waiting for a robot response', async () => {
  const { controller, transport, clock } = await readyController((did, cid) => did === DID_SPHERO && cid === CID_SET_MAIN_LED);
  const awaitingAck = controller.setMainLed(red);
  const power = controller.getPowerState();
  controller.roll(40, 90);
  const stopped = controller.stop();

  await clock.advance(120);
  expect(transport.commands.map(command => command.cid)).toEqual([CID_SET_MAIN_LED, CID_ROLL, CID_GET_POWER_STATE]);
  expect(transport.commands[1]?.data).toEqual(Uint8Array.of(0, 0, 90, ROLL_MODE_STOP, 0));
  expect((await stopped).ok).toBe(true);
  expect((await power).ok).toBe(true);
  await clock.advance(1000);
  expect((await awaitingAck).ok).toBe(false);
});

test('missing responses time out without blocking subsequent commands', async () => {
  let dropPower = false;
  const { controller, transport, clock } = await readyController((did, cid) => dropPower && did === DID_CORE && cid === CID_GET_POWER_STATE);
  dropPower = true;
  const missing = controller.getPowerState();
  const later = controller.setMainLed(red);
  let settled = false;
  void missing.then(() => { settled = true; });

  await clock.advance(999);
  expect(transport.commands.map(command => command.cid)).toEqual([CID_GET_POWER_STATE, CID_SET_MAIN_LED]);
  expect((await later).ok).toBe(true);
  expect(settled).toBe(false);
  await clock.advance(1);
  expect(await missing).toEqual({ ok: false, error: { kind: 'timeout', did: DID_CORE, cid: CID_GET_POWER_STATE } });
});

test('joystick dead man stops at 500 ms unless heartbeats sustain the roll keepalive', async () => {
  const { controller, transport, clock } = await readyController();
  const modes = () => transport.commands.map(command => command.data[3]);

  controller.driveJoystick(0, 1, 60);
  await clock.advance(499);
  expect(modes()).toEqual([ROLL_MODE_GO]);
  await clock.advance(1);
  expect(modes()).toEqual([ROLL_MODE_GO, ROLL_MODE_STOP]);

  await clock.advance(60);
  transport.commands.length = 0;
  controller.driveJoystick(0, 1, 60);
  for (let i = 0; i < 6; i++) {
    await clock.advance(150);
    controller.driveJoystick(0, 1, 60);
  }
  expect(modes()).toEqual([ROLL_MODE_GO, ROLL_MODE_GO]);
  await clock.advance(100);
  expect(modes()).toEqual([ROLL_MODE_GO, ROLL_MODE_GO, ROLL_MODE_GO]);
  await clock.advance(400);
  expect(modes()).toEqual([ROLL_MODE_GO, ROLL_MODE_GO, ROLL_MODE_GO, ROLL_MODE_STOP]);
  await clock.advance(500);
  expect(transport.commands).toHaveLength(4);
});

test('the joystick frame turns what pushing up means, across north', async () => {
  const { controller, transport, clock } = await readyController();
  const heading = () => {
    const { data } = transport.commands.at(-1)!;
    return (data[1]! << 8) | data[2]!;
  };

  controller.driveJoystick(0, 1, 60, 90);
  await clock.advance(120);
  expect(heading()).toBe(90);
  controller.driveJoystick(1, 0, 60, 300);
  await clock.advance(120);
  expect(heading()).toBe(30);
});

test('a start from rest rolls harder for 300 ms, never above max, then settles on the push', async () => {
  const { controller, transport, clock } = await readyController();
  const speeds = () => transport.commands.map(command => command.data[0]);

  // A third of the way out at Med (85) asks for 41; the start rolls 66.
  controller.driveJoystick(0, 0.3, 85);
  await clock.advance(150);
  controller.driveJoystick(0, 0.3, 85);
  await clock.advance(149);
  expect(speeds()).toEqual([66]);
  await clock.advance(1);
  expect(speeds()).toEqual([66, 41]);
  controller.driveJoystick(0, 0.3, 85);
  await clock.advance(100);
  expect(speeds()).toEqual([66, 41]);

  controller.stop();
  await clock.advance(100);
  transport.commands.length = 0;
  controller.driveJoystick(0, 0.6, 50);
  await clock.advance(100);
  expect(speeds()).toEqual([50]);
});

test('didSleep disconnects remotely and drops queued commands and roll keepalive', async () => {
  const { controller, transport, clock } = await readyController();
  controller.driveJoystick(0, 1, 60);
  const power = controller.getPowerState();
  const didSleep = Uint8Array.of(SOP1, SOP2_ASYNC, ASYNC_DID_SLEEP, 0, 1, 0);
  didSleep[5] = checksum(didSleep, 2, 5);
  transport.inject(didSleep);

  await clock.advance(1000);
  expect(controller.state).toEqual({ kind: 'disconnected', reason: 'remote' });
  expect(await power).toEqual({ ok: false, error: { kind: 'not-ready', state: 'disconnected' } });
  expect(transport.commands.map(command => command.cid)).toEqual([CID_ROLL]);
});

test('a GATT write that never settles drops the link instead of holding STOP behind it', async () => {
  let stall = false;
  const clock = new FakeClock();
  const transport = new FakeTransport({ schedule: clock.setTimeout, stallWrite: () => stall });
  const controller = new Bb8Controller(transport, clock);
  const connected = controller.connect('BB-test');
  await clock.advance(1300);
  expect((await connected).ok).toBe(true);
  // Startup arms the robot's own safety: stop on disconnect, motion timeouts enabled, 1500 ms timeout.
  const sphero = transport.commands.filter(command => command.did === DID_SPHERO).map(command => command.cid);
  expect(sphero.slice(0, 4)).toEqual([0x37, 0x36, 0x35, 0x34]);
  expect(transport.commands.find(command => command.cid === 0x34)?.data).toEqual(Uint8Array.of(0x05, 0xdc));

  stall = true;
  controller.roll(60, 0);
  const stopped = controller.stop();
  await clock.advance(999);
  expect(controller.state.kind).toBe('ready');
  await clock.advance(1);
  // With the link gone, the robot's stop-on-disconnect and motion timeout stop it (doc 06).
  expect(controller.state).toEqual({ kind: 'disconnected', reason: 'timeout' });
  expect((await stopped).ok).toBe(false);
});
