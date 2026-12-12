export type SessionHeader = {
  t: 0;
  k: 'header';
  format: 'bb8-session';
  version: 1;
  app: { version: string; commit: string | null };
  device: { name: string | null; firmware: { bytes: readonly number[] } | null;
    batteryStart: { state: number; voltageRaw: number } | null };
  phone: { model: string | null; android: string | null };
  room: { id: string; startedAtHome: boolean } | null;
  config: {
    streaming: { N: number; M: number; mask: string; mask2: string; pcnt: number };
    collision: { meth: number; xt: number; xspd: number; yt: number; yspd: number; dead: number };
    brainParams: Record<string, unknown>;
  };
  ml: {
    mapCompleter: { modelId: string | null; modelVersion: string | null; weightsSha256: string | null };
    exploration: { policy: 'classic' | 'rl'; modelId: string | null; modelVersion: string | null; weightsSha256: string | null };
  };
  seed: number;
  label?: string;
  startedAtMs?: number;
};

export type SessionStopReason = 'user' | 'disconnect' | 'error';

export type SessionEvent =
  | { k: 'rx' | 'tx'; hex: string; rttMs?: number }
  | { k: 'sample'; x: number | null; y: number | null; vx: number | null; vy: number | null;
    yaw: number | null; ax: number | null; ay: number | null; az: number | null }
  | { k: 'collision'; ax: number; ay: number; az: number; axis: number; magX: number; magY: number;
    speed: number; robotTs: number }
  | { k: 'cmd'; kind: 'roll' | 'rotate' | 'stop'; speed?: number; heading?: number;
    source: 'joystick' | 'brain' | 'animation' }
  | { k: 'intent'; kind: string; [field: string]: unknown }
  | { k: 'brain'; pose: { x: number; y: number; theta: number }; spread: number; mode: string; events: readonly unknown[];
    plannedRoute?: readonly (readonly [number, number])[]; frontiers?: readonly (readonly [number, number])[] }
  | { k: 'power'; state: number; voltage: number | null }
  | { k: 'diag'; what: string; detail: unknown }
  | { k: 'mark'; label: string }
  | { k: 'reanchor'; source: 'button' | 'returnHome' }
  | { k: 'behavior'; name: string }
  /** Phase 9: a model loaded (once per session), or one RL explore decision with the chosen action. */
  /** Doc 21 corrector: engaged / fell back to raw odometry, re-estimated the bias, or a wall re-anchored. */
  | { k: 'loc'; event: 'engaged' | 'fallback' | 'bias' | 'wallReanchor'; bias: number; inlierFraction: number | null;
    sigmaDeg: number; contacts: number; correctionM?: number }
  | { k: 'ml'; event: 'loaded' | 'decision'; modelId: string; modelVersion: string; weightsSha256: string;
    featureVersion: string; actionSetVersion: string | null; policy: 'classic' | 'rl' | null; action: string | null }
  /** Assisted driving (doc 20 §6): the model loaded or the assist became unavailable, or what it did to the stick. */
  | { k: 'assist'; event: 'loaded' | 'unavailable'; mode: 'learned' | 'nominal' | null; reason: string | null;
    modelId?: string; modelVersion?: string; weightsSha256?: string }
  | { k: 'assist'; event: 'intervention'; kind: string; speed: number; stickSpeed: number; bendDeg: number };

export type SessionStats = Readonly<{
  durationMs: number;
  activeDriveMs: number;
  distanceM: number;
  maxSpeedMps: number;
  avgSpeedMps: number;
  collisions: number;
  marks: number;
  markCounts: Readonly<Record<string, number>>;
  modes: readonly string[];
  areaWidthM: number;
  areaHeightM: number;
  batteryStartV: number | null;
  batteryEndState: number | null;
  sampleCount: number;
  rxGapCount: number;
}>;

export type SessionFooter = { k: 'footer'; reason: SessionStopReason; eventCount?: number; stats?: SessionStats };
export type SessionLine = SessionHeader | ((SessionEvent | SessionFooter) & { t: number });

export type SessionSummary = {
  name: string;
  label: string | null;
  startedAtMs: number | null;
  durationMs: number | null;
  eventCount: number | null;
  bytes: number;
  stats: SessionStats | null;
};
