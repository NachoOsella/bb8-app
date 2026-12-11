import { expect, test } from 'bun:test';
import type { Scheduler, TimerHandle } from '../controller';
import { BrainLoop } from './brainLoop';

class Clock implements Scheduler {
  time = 0;
  private id = 0;
  private readonly timers = new Map<TimerHandle, { at: number; run: () => void; every?: number }>();
  now = () => this.time;
  setTimeout = (run: () => void, ms: number): TimerHandle => this.add(run, ms);
  setInterval = (run: () => void, ms: number): TimerHandle => this.add(run, ms, ms);
  clearTimeout = (id: TimerHandle) => void this.timers.delete(id);
  clearInterval = this.clearTimeout;
  private add(run: () => void, ms: number, every?: number): TimerHandle {
    this.timers.set(++this.id, { at: this.time + ms, run, every });
    return this.id;
  }

  /** Runs every timer due within `ms`, a sample every 100 ms when `samples` is given. */
  advance(ms: number, samples?: (atMs: number) => void): void {
    const end = this.time + ms;
    let nextSample = samples ? this.time + 100 : Infinity;
    for (;;) {
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (nextSample <= end && (!due || nextSample <= due[1].at)) {
        this.time = nextSample;
        samples!(nextSample);
        nextSample += 100;
        continue;
      }
      if (!due) break;
      const [id, timer] = due;
      this.time = Math.max(this.time, timer.at); // an overdue timer runs late, once
      if (timer.every === undefined) this.timers.delete(id);
      else timer.at = Math.max(timer.at + timer.every, this.time + 1);
      timer.run();
    }
    this.time = end;
  }

  /** The JS thread is busy: time passes and nothing runs. */
  freeze(ms: number): void {
    this.time += ms;
  }
}

function setup(stepMs = 0) {
  const clock = new Clock();
  const ended: string[] = [];
  const late: string[] = [];
  let steps = 0;
  const loop = new BrainLoop(clock, (_now, accept) => {
    clock.time += stepMs;
    if (accept()) steps++;
  }, { onStop: reason => ended.push(reason), onLate: kind => late.push(kind) });
  const sample = (atMs: number) => loop.onSample(atMs);
  return { clock, loop, ended, late, sample, steps: () => steps };
}

test('a phone that freezes once keeps autonomy going, but silent sensors still stop it at 500 ms', () => {
  const { clock, loop, ended, late, sample, steps } = setup();
  loop.start(0);
  clock.advance(1000, sample);
  clock.freeze(900); // a long render: no tick, no watchdog, no sample
  clock.advance(1000, sample);
  expect(ended).toEqual([]);
  expect(late).toEqual(['stall']);
  expect(steps()).toBeGreaterThan(15);

  clock.advance(600); // the robot goes quiet
  expect(ended).toEqual(['sensor-timeout']);
});

test('a step that runs past the deadline is dropped; three late events in a row end the loop', () => {
  const { clock, loop, ended, late, sample } = setup(600);
  loop.start(0);
  clock.advance(3000, sample);
  expect(late.slice(0, 2)).toEqual(['slow-step', 'slow-step']);
  expect(ended).toEqual(['brain-timeout']);
});
