import type { SessionEvent, SessionHeader, SessionLine, SessionStopReason } from './schema';
import { SessionStatsAccumulator } from './stats';

export interface SessionWriter {
  writeBytes(bytes: Uint8Array): void | Promise<void>;
  close(): void;
}

export class Recorder {
  private readonly encoder = new TextEncoder();
  private readonly stats = new SessionStatsAccumulator();
  private lines: string[] = [];
  private lastTime = 0;
  private events = 0;
  private bytes = 0;
  private writing?: Promise<void>;
  private closing?: Promise<void>;

  constructor(private readonly writer: SessionWriter, header: SessionHeader, readonly startedAtMs: number) {
    this.stats.onHeader(header);
    this.buffer(header);
  }

  get eventCount(): number {
    return this.events;
  }

  get bytesWritten(): number {
    return this.bytes;
  }

  append(event: SessionEvent, atMs: number): void {
    if (this.closing) return;
    const t = this.relativeTime(atMs);
    this.stats.onEvent(event, t);
    this.buffer({ ...event, t });
    this.events++;
  }

  // The runtime calls this once a second. Only one write can advance the file offset at a time.
  flush(): Promise<void> {
    if (this.writing) return this.writing;
    if (this.lines.length === 0) return Promise.resolve();
    const bytes = this.encoder.encode(this.lines.join(''));
    this.lines = [];
    this.writing = Promise.resolve().then(async () => {
      await this.writer.writeBytes(bytes);
      this.bytes += bytes.byteLength;
    }).finally(() => { this.writing = undefined; });
    return this.writing;
  }

  stop(reason: SessionStopReason, atMs: number): Promise<void> {
    if (this.closing) return this.closing;
    const t = this.relativeTime(atMs);
    this.buffer({ k: 'footer', t, reason, eventCount: this.events, stats: this.stats.snapshot(t) });
    this.closing = (async () => {
      try {
        try {
          await this.writing;
        } finally {
          await this.flush();
        }
      } finally {
        this.writer.close();
      }
    })();
    return this.closing;
  }

  private relativeTime(atMs: number): number {
    this.lastTime = Math.max(this.lastTime, Math.round(atMs - this.startedAtMs));
    return this.lastTime;
  }

  private buffer(line: SessionLine): void {
    this.lines.push(JSON.stringify(line) + '\n');
  }
}
