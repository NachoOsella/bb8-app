import { expect, test } from 'bun:test';
import type { Scheduler, TimerHandle } from '../controller';
import { CID_ROLL, DID_SPHERO, ROLL_MODE_GO, ROLL_MODE_STOP } from '../protocol';
// eslint-disable-next-line no-restricted-imports -- The runtime safety test exercises the real controller against a simulated robot.
import { Simulator } from '../sim/Simulator';
// eslint-disable-next-line no-restricted-imports -- Test-only transport injected through the runtime's BLE interface.
import { SimTransport } from '../transport/testing/SimTransport';
import { Runtime } from './Runtime';
import * as preview from './spatialPreviewModels.generated';

class FakeClock implements Scheduler {
  private time = 0;
  private nextId = 0;
  private readonly timers = new Map<TimerHandle, { at: number; callback: () => void; everyMs?: number }>();

  now = (): number => this.time;

  setTimeout = (callback: () => void, delayMs: number): TimerHandle => this.add(callback, delayMs);
  setInterval = (callback: () => void, delayMs: number): TimerHandle => this.add(callback, delayMs, delayMs);
  clearTimeout = (id: TimerHandle): void => { this.timers.delete(id); };
  clearInterval = this.clearTimeout;

  private add(callback: () => void, delayMs: number, everyMs?: number): TimerHandle {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.time + delayMs, callback, everyMs });
    return id;
  }

  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    // Let asynchronous transport writes settle between virtual timer callbacks.
    await Bun.sleep(0);
    for (;;) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      this.time = timer.at;
      if (timer.everyMs === undefined) this.timers.delete(id);
      else timer.at += timer.everyMs;
      timer.callback();
      await Bun.sleep(0);
    }
    this.time = end;
  }
}

test('autonomy sends STOP at 500 ms without a fresh streaming sample', async () => {
  const clock = new FakeClock();
  const transport = new SimTransport(new Simulator({
    name: 'empty', bounds: [[-1, -1], [1, -1], [1, 1], [-1, 1]], obstacles: [],
    home: { x: 0, y: 0, headingDeg: 0 },
  }, 1));
  const runtime = new Runtime(transport, undefined, { scheduler: clock });
  const rollModes = () => transport.commands
    .filter(command => command.did === DID_SPHERO && command.cid === CID_ROLL)
    .map(command => command.data[3]);

  try {
    const connecting = runtime.connect('bb8-sim');
    await clock.advance(1400);
    await connecting;
    expect(runtime.getSnapshot().connection.kind).toBe('ready');
    expect(runtime.getSnapshot().spatialPreviewAvailable).toBe(false);
    expect(runtime.getSnapshot().phase10Autonomy).toBe(false);

    runtime.startExplore();
    await clock.advance(25);
    transport.step(100); // One sample, arriving between brain ticks.
    await clock.advance(499);
    expect(runtime.getSnapshot().mode).toBe('explore');
    expect(rollModes()).toEqual([ROLL_MODE_STOP, ROLL_MODE_GO]);

    await clock.advance(1);
    expect(runtime.getSnapshot().mode).toBe('manual');
    expect(rollModes()).toEqual([ROLL_MODE_STOP, ROLL_MODE_GO, ROLL_MODE_STOP]);
  } finally {
    const disposing = runtime.dispose();
    await clock.advance(500);
    await disposing;
  }
});

test('an unexpected drop reconnects on its own and keeps the map, but autonomy waits for "at home"', async () => {
  const clock = new FakeClock();
  const transport = new SimTransport(new Simulator({
    name: 'empty', bounds: [[-2, -2], [2, -2], [2, 2], [-2, 2]], obstacles: [],
    home: { x: 0, y: 0, headingDeg: 0 },
  }, 1));
  const runtime = new Runtime(transport, undefined, { scheduler: clock });
  const goRolls = () => transport.commands
    .filter(command => command.did === DID_SPHERO && command.cid === CID_ROLL && command.data[3] === ROLL_MODE_GO).length;

  try {
    const connecting = runtime.connect('bb8-sim');
    await clock.advance(1400);
    await connecting;
    for (let i = 0; i < 10; i++) {
      runtime.setJoystick(0, 1);
      transport.step(150);
      await clock.advance(150);
    }
    runtime.releaseJoystick();
    await clock.advance(200);
    const path = runtime.getSnapshot().mapPath.length;
    expect(path).toBeGreaterThan(2);

    transport.dropLink();
    await clock.advance(999);
    expect(runtime.getSnapshot().connection.kind).toBe('disconnected');
    const rollsAtDrop = goRolls();
    await clock.advance(1 + 1400);
    const reconnected = runtime.getSnapshot();
    expect(reconnected.connection.kind).toBe('ready');
    expect(reconnected.mapPath.length).toBe(path);
    expect(reconnected.lifted).toBe(true);

    runtime.startExplore();
    await clock.advance(100);
    expect(runtime.getSnapshot().mode).toBe('manual');
    expect(goRolls()).toBe(rollsAtDrop);

    runtime.reanchorHome();
    expect(runtime.getSnapshot().lifted).toBe(false);
    runtime.startExplore();
    expect(runtime.getSnapshot().mode).toBe('explore');
  } finally {
    const disposing = runtime.dispose();
    await clock.advance(500);
    await disposing;
  }
});

test('after Aim, turning the phone turns what up means; turning following off keeps it there', async () => {
  const clock = new FakeClock();
  const transport = new SimTransport(new Simulator({
    name: 'empty', bounds: [[-1, -1], [1, -1], [1, 1], [-1, 1]], obstacles: [],
    home: { x: 0, y: 0, headingDeg: 0 },
  }, 1));
  const runtime = new Runtime(transport, undefined, { scheduler: clock });
  const lastRollHeading = () => {
    const { data } = transport.commands.filter(command => command.did === DID_SPHERO && command.cid === CID_ROLL).at(-1)!;
    return (data[1]! << 8) | data[2]!;
  };
  const pushUp = async () => {
    runtime.setJoystick(0, 1);
    await clock.advance(120);
    const heading = lastRollHeading();
    const releasing = runtime.releaseJoystick();
    await clock.advance(120);
    await releasing;
    return heading;
  };

  try {
    const connecting = runtime.connect('bb8-sim');
    await clock.advance(1400);
    await connecting;
    expect(runtime.getSnapshot().followPhone).toBe(false); // Sphero's own apps: aim once, fixed room frame.
    runtime.setFollowPhone(true);
    const aiming = runtime.beginAim();
    await clock.advance(300);
    await aiming;
    runtime.setPhoneHeading(10);
    const confirming = runtime.confirmAim();
    await clock.advance(300);
    await confirming;
    const aimed = runtime.getSnapshot().frameDeg;

    runtime.setPhoneHeading(100);
    expect(await pushUp()).toBe((aimed + 90) % 360);
    runtime.setPhoneHeading(350);
    expect(await pushUp()).toBe((aimed + 340) % 360);

    runtime.setFollowPhone(false);
    runtime.setPhoneHeading(200);
    expect(await pushUp()).toBe((aimed + 340) % 360);
  } finally {
    const disposing = runtime.dispose();
    await clock.advance(500);
    await disposing;
  }
});

test('a canceled gesture always ends with STOP, and nothing moves BB-8 after it', async () => {
  const clock = new FakeClock();
  const transport = new SimTransport(new Simulator({
    name: 'empty', bounds: [[-1, -1], [1, -1], [1, 1], [-1, 1]], obstacles: [],
    home: { x: 0, y: 0, headingDeg: 0 },
  }, 1));
  const runtime = new Runtime(transport, undefined, { scheduler: clock });
  const rolls = () => transport.commands.filter(command => command.did === DID_SPHERO && command.cid === CID_ROLL);

  try {
    const connecting = runtime.connect('bb8-sim');
    await clock.advance(1400);
    await connecting;

    for (const gesture of ['lookAround', 'nod', 'shakeNo', 'shiver'] as const) {
      const before = rolls().length;
      runtime.playGesture(gesture);
      await clock.advance(250);
      expect(runtime.getSnapshot().gesture).toBe(gesture);
      expect(rolls().length).toBeGreaterThan(before);

      runtime.cancelGesture();
      await clock.advance(200); // The STOP waits its turn behind rolls already queued.
      expect(runtime.getSnapshot().gesture).toBeNull();
      expect(rolls().at(-1)!.data[3]).toBe(ROLL_MODE_STOP);
      const sent = rolls().length;
      await clock.advance(3000);
      expect(rolls().length).toBe(sent);
    }

    // Played to the end, a gesture stops too.
    runtime.playGesture('lookAround');
    await clock.advance(3000);
    expect(runtime.getSnapshot().gesture).toBeNull();
    expect(rolls().at(-1)!.data[3]).toBe(ROLL_MODE_STOP);
  } finally {
    const disposing = runtime.dispose();
    await clock.advance(500);
    await disposing;
  }
});

test('collisions during a gesture never reach the map', async () => {
  const clock = new FakeClock();
  // Bumps on the head every few hundred milliseconds, with nothing around to bump into.
  const transport = new SimTransport(new Simulator({
    name: 'empty', bounds: [[-1, -1], [1, -1], [1, 1], [-1, 1]], obstacles: [],
    home: { x: 0, y: 0, headingDeg: 0 },
  }, 1, { headCollisionRate: 4 }));
  const runtime = new Runtime(transport, undefined, { scheduler: clock });

  try {
    const connecting = runtime.connect('bb8-sim');
    await clock.advance(1400);
    await connecting;

    runtime.playGesture('lookAround');
    for (let elapsed = 0; elapsed < 1800; elapsed += 50) {
      transport.step(50);
      await clock.advance(50);
    }
    const duringGesture = runtime.getSnapshot();
    expect(duringGesture.collisionCount).toBeGreaterThan(0);
    expect(duringGesture.mapCollisions).toHaveLength(0);

    await clock.advance(500);
    expect(runtime.getSnapshot().gesture).toBeNull();
    // The same bumps with no gesture playing are mapped: the test can see a hit.
    for (let elapsed = 0; elapsed < 2000 && runtime.getSnapshot().mapCollisions.length === 0; elapsed += 50) {
      transport.step(50);
      await clock.advance(50);
    }
    expect(runtime.getSnapshot().mapCollisions.length).toBeGreaterThan(0);
  } finally {
    const disposing = runtime.dispose();
    await clock.advance(500);
    await disposing;
  }
});

test('spatial preview requires Explore, uses a real model decision, and keeps STOP available', async () => {
  const clock = new FakeClock();
  const transport = new SimTransport(new Simulator({
    name: 'spatial-preview-check', bounds: [[-2, -2], [2, -2], [2, 2], [-2, 2]], obstacles: [],
    home: { x: 0, y: 0, headingDeg: 0 },
  }, 31));
  const runtime = new Runtime(transport, undefined, { scheduler: clock, spatialPreview: preview });
  const rollModes = () => transport.commands
    .filter(command => command.did === DID_SPHERO && command.cid === CID_ROLL)
    .map(command => command.data[3]);
  try {
    const connecting = runtime.connect('bb8-sim');
    await clock.advance(1400);
    await connecting;
    expect(runtime.getSnapshot().spatialPreviewAvailable).toBe(true);
    expect(runtime.getSnapshot().phase10Autonomy).toBe(true);
    expect(runtime.getSnapshot().localization).not.toBeNull();
    expect(runtime.getSnapshot().mode).toBe('manual');
    expect(rollModes()).not.toContain(ROLL_MODE_GO);
    runtime.startExplore();
    let decided = false;
    for (let i = 0; i < 90 && !decided; i++) {
      transport.step(100);
      await clock.advance(100);
      decided = runtime.getSnapshot().phase10?.usedPolicy === true;
    }
    expect(decided).toBe(true);
    const stopping = runtime.stopAutonomy();
    await clock.advance(25);
    await stopping;
    expect(runtime.getSnapshot().mode).toBe('manual');
    expect(rollModes().at(-1)).toBe(ROLL_MODE_STOP);
    runtime.setBetterLocalization(false);
    runtime.startExplore();
    expect(runtime.getSnapshot().mlNotice).toContain('Using deterministic exploration');
    expect(runtime.getSnapshot().phase10?.usedPolicy).not.toBe(true);
    const stopFallback = runtime.stopAutonomy();
    await clock.advance(1500);
    await stopFallback;
    runtime.setPhase10Autonomy(false);
    expect(runtime.getSnapshot().phase10Autonomy).toBe(false);
  } finally {
    const disposing = runtime.dispose();
    await clock.advance(500);
    await disposing;
  }
});
