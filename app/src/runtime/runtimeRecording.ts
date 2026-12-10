import { Recorder } from '../recorder/Recorder';
import type { SessionEvent, SessionHeader, SessionStopReason } from '../recorder/schema';
import type { SessionStorage } from './sessionStorage';

export type RecordingSnapshot = {
  recording: boolean;
  recordingName: string | null;
  recordingStartedAtMs: number | null;
  recordingEvents: number;
};

export class RuntimeRecording {
  private active?: { name: string; recorder: Recorder; startedAtMs: number; timer: ReturnType<typeof setInterval> };
  private finishing?: Promise<void>;
  private closingName?: string;

  constructor(
    private readonly storage: SessionStorage | undefined,
    private readonly onError: (cause: unknown) => void,
  ) {}

  get name(): string | undefined {
    return this.active?.name ?? this.closingName;
  }

  get busy(): boolean {
    return this.active !== undefined || this.finishing !== undefined;
  }

  snapshot(): RecordingSnapshot {
    const active = this.active;
    return {
      recording: active !== undefined,
      recordingName: active?.name ?? null,
      recordingStartedAtMs: active?.startedAtMs ?? null,
      recordingEvents: active?.recorder.eventCount ?? 0,
    };
  }

  start(header: SessionHeader, nowMs: number, wallMs: number): void {
    if (this.busy || !this.storage) return;
    const { name, writer } = this.storage.create(wallMs);
    const recorder = new Recorder(writer, header, nowMs);
    const flush = () => {
      void recorder.flush().catch(cause => {
        if (this.active?.recorder !== recorder) return;
        this.onError(cause);
      });
    };
    const timer = setInterval(flush, 1000);
    this.active = { name, recorder, startedAtMs: wallMs, timer };
    flush();
  }

  append(event: SessionEvent, atMs: number): void {
    this.active?.recorder.append(event, atMs);
  }

  stop(reason: SessionStopReason, atMs: number): Promise<void> {
    if (this.finishing) return this.finishing;
    const active = this.active;
    if (!active) return Promise.resolve();
    this.active = undefined;
    this.closingName = active.name;
    clearInterval(active.timer);
    this.finishing = active.recorder.stop(reason, atMs).finally(() => {
      this.finishing = undefined;
      this.closingName = undefined;
    });
    return this.finishing;
  }
}
