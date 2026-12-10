import {
  buildRoll, buildStop, BYTE_MASK, CMD_SAFE_INTERVAL_MS, DEFAULT_MTU_PAYLOAD, MRSP,
  SOP2_RESPONSE, COMMAND_CHARACTERISTIC, ROBOT_SERVICE,
  type ProtocolError, type ResponsePacket,
} from '../protocol';
import { err, ok, type Result } from '../shared/result';
import type { BleTransport, TransportError } from '../transport/BleTransport';
import type { ControllerError, Scheduler, TimerHandle } from './types';

const RESPONSE_TIMEOUT_MS = 1000; // doc 06
// A GATT write that never settles would hold every later write, STOP included (doc 06 §Command queue).
export const WRITE_TIMEOUT_MS = 1000;
const ROLL_KEEPALIVE_MS = 500; // doc 06
const NO_DATA = new Uint8Array();
const CLOSED: Result<never, ControllerError> = err({ kind: 'not-ready', state: 'disconnected' });

type CommandResult = Result<Uint8Array, ControllerError>;
type Build = (seq: number) => Result<Uint8Array, ProtocolError>;
type Job = { build: Build; resolve: (result: CommandResult) => void };
type Pending = { did: number; cid: number; job: Job; sentAtMs: number; timer?: TimerHandle };

export class CommandQueue {
  private readonly jobs: Job[] = [];
  private readonly pending = new Map<number, Pending>();
  private seq = 0;
  private writing = false;
  private activeJob?: Job;
  private closed = false;
  private nextWriteAt = -Infinity;
  private wakeTimer?: TimerHandle;
  private stopJob?: Job;
  private beforeStop?: Job;
  private stopResult?: Promise<CommandResult>;
  private rollPending = false;
  private rollSpeed = 0;
  private rollHeading = 0;
  private keepalive?: TimerHandle;
  private motionGeneration = 0;

  constructor(
    private readonly transport: BleTransport,
    private readonly scheduler: Scheduler,
    private readonly onRollError: (error: ControllerError) => void,
    private readonly canSendRoll: () => boolean = () => true,
    private readonly onTx?: (bytes: Uint8Array, atMs: number) => void,
    // The link is in an unknown state: the owner should drop it, and the robot's own safety stops it.
    private readonly onWriteTimeout?: () => void,
  ) {}

  get moving(): boolean {
    return this.rollSpeed > 0;
  }

  enqueue(build: Build): Promise<CommandResult> {
    if (this.closed) return Promise.resolve(CLOSED);
    return new Promise(resolve => {
      this.jobs.push({ build, resolve });
      this.drain();
    });
  }

  roll(speed: number, heading: number): void {
    if (this.closed) return;
    this.rollSpeed = speed;
    this.rollHeading = heading;
    this.rollPending = true;
    this.cancelKeepalive();
    this.drain();
  }

  stop(heading: number, beforeStop?: Build): Promise<CommandResult> {
    if (this.closed) return Promise.resolve(CLOSED);
    this.rollPending = false;
    this.rollSpeed = 0;
    this.motionGeneration++;
    this.cancelKeepalive();
    if (this.stopResult) return this.stopResult;

    // On disconnect, write streaming-off before STOP without waiting for its robot reply.
    if (beforeStop) this.beforeStop = { build: beforeStop, resolve: () => {} };
    this.stopResult = new Promise(resolve => {
      this.stopJob = {
        build: seq => buildStop(seq, heading),
        resolve: result => {
          this.stopResult = undefined;
          resolve(result);
        },
      };
    });
    this.drain();
    return this.stopResult;
  }

  receive({ seq, mrsp, data }: ResponsePacket): number | undefined {
    const response = this.pending.get(seq);
    if (!response) return;

    this.pending.delete(seq);
    if (response.timer !== undefined) this.scheduler.clearTimeout(response.timer);
    response.job.resolve(mrsp === MRSP.OK
      ? ok(data)
      : err({ kind: 'robot', code: mrsp, did: response.did, cid: response.cid }));
    return this.scheduler.now() - response.sentAtMs;
  }

  close(): void {
    this.closed = true;
    this.rollPending = false;
    this.rollSpeed = 0;
    this.cancelKeepalive();
    if (this.wakeTimer !== undefined) this.scheduler.clearTimeout(this.wakeTimer);
    this.stopJob?.resolve(CLOSED);
    this.stopJob = undefined;
    this.beforeStop = undefined;
    this.activeJob?.resolve(CLOSED);
    for (const job of this.jobs) job.resolve(CLOSED);
    this.jobs.length = 0;
    for (const response of this.pending.values()) {
      if (response.timer !== undefined) this.scheduler.clearTimeout(response.timer);
      response.job.resolve(CLOSED);
    }
    this.pending.clear();
  }

  private cancelKeepalive(): void {
    if (this.keepalive !== undefined) this.scheduler.clearTimeout(this.keepalive);
    this.keepalive = undefined;
  }

  private readonly drain = (): void => {
    if (this.closed || this.writing || this.wakeTimer !== undefined ||
        (!this.stopJob && this.jobs.length === 0 && !this.rollPending)) return;

    const delay = this.nextWriteAt - this.scheduler.now();
    if (delay > 0) {
      this.wakeTimer = this.scheduler.setTimeout(() => {
        this.wakeTimer = undefined;
        this.drain();
      }, delay);
      return;
    }

    const job = this.beforeStop ?? this.stopJob ?? this.jobs.shift();
    if (this.beforeStop) this.beforeStop = undefined;
    else this.stopJob = undefined;
    if (!job) {
      this.rollPending = false;
      if (!this.canSendRoll()) return;
    }

    // Skip outstanding SEQs if the counter wraps before all replies arrive.
    if (this.pending.size > BYTE_MASK) {
      this.finish(job, CLOSED);
      return;
    }
    while (this.pending.has(this.seq)) this.seq = (this.seq + 1) & BYTE_MASK;
    const seq = this.seq;
    this.seq = (seq + 1) & BYTE_MASK;
    const built = job ? job.build(seq) : buildRoll(seq, this.rollSpeed, this.rollHeading);
    if (!built.ok) {
      this.finish(job, err({ kind: 'protocol', cause: built.error }));
      this.drain();
      return;
    }

    this.writing = true;
    this.activeJob = job;
    this.nextWriteAt = this.scheduler.now() + CMD_SAFE_INTERVAL_MS;
    void this.send(job, seq, built.value);
  };

  private async send(job: Job | undefined, seq: number, bytes: Uint8Array): Promise<void> {
    const generation = this.motionGeneration;
    const startedAt = this.scheduler.now();
    const expectsRobotReply = bytes[1] === SOP2_RESPONSE;
    // Register before writing: notifications can arrive before the GATT write promise settles.
    const response: Pending | undefined = expectsRobotReply && job
      ? { did: bytes[2]!, cid: bytes[3]!, job, sentAtMs: startedAt } : undefined;
    if (response) this.pending.set(seq, response);
    const mtuPayload = this.transport.mtu - 3;
    const limit = mtuPayload > 0 ? mtuPayload : DEFAULT_MTU_PAYLOAD;
    try {
      this.onTx?.(bytes, startedAt);
      for (let offset = 0; offset < bytes.length; offset += limit) {
        const fragment = bytes.length <= limit ? bytes : bytes.subarray(offset, offset + limit);
        const result = await writeWithin(
          this.transport, this.scheduler, ROBOT_SERVICE, COMMAND_CHARACTERISTIC, fragment, GATT_WRITE);
        if (this.closed) return;
        if (!result.ok) {
          this.pending.delete(seq);
          this.finish(job, err({ kind: 'transport', cause: result.error }));
          if (result.error.kind === 'timeout') this.onWriteTimeout?.();
          return;
        }
      }

      if (response && this.pending.get(seq) === response) {
        const { did, cid } = response;
        response.timer = this.scheduler.setTimeout(() => {
          this.pending.delete(seq);
          response.job.resolve(err({ kind: 'timeout', did, cid }));
        }, RESPONSE_TIMEOUT_MS);
      } else if (!expectsRobotReply) {
        this.finish(job, ok(NO_DATA));
        if (!job && generation === this.motionGeneration && !this.rollPending && this.rollSpeed > 0) {
          this.keepalive = this.scheduler.setTimeout(() => {
            this.keepalive = undefined;
            this.rollPending = true;
            this.drain();
          }, Math.max(0, ROLL_KEEPALIVE_MS - (this.scheduler.now() - startedAt)));
        }
      }
    } finally {
      this.activeJob = undefined;
      this.writing = false;
      this.drain();
    }
  }

  private finish(job: Job | undefined, result: CommandResult): void {
    if (job) job.resolve(result);
    else if (!result.ok) this.onRollError(result.error);
  }
}

// Do not mix GATT write types on the command characteristic on Android (doc 05).
const GATT_WRITE = { withResponse: true };

/** Settles with a `timeout` error if the transport has not answered within WRITE_TIMEOUT_MS. */
export function writeWithin(
  transport: BleTransport, scheduler: Scheduler, service: string, characteristic: string,
  data: Uint8Array, opts: { withResponse?: boolean },
): Promise<Result<void, TransportError>> {
  return new Promise(resolve => {
    let settled = false;
    const settle = (result: Result<void, TransportError>) => {
      if (settled) return;
      settled = true;
      scheduler.clearTimeout(timer);
      resolve(result);
    };
    const timer = scheduler.setTimeout(() => settle(err({ kind: 'timeout' })), WRITE_TIMEOUT_MS);
    transport.write(service, characteristic, data, opts).then(settle, (cause: unknown) => settle(err({
      kind: 'native', operation: 'write', message: cause instanceof Error ? cause.message : String(cause),
    })));
  });
}
