import type { Score } from './score';

// The Web Audio subset the player needs. `react-native-audio-api` implements it (ADR-017, ADR-027),
// and so does a desktop browser, so the same code plays recipes on a PC for quick listening.
export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime(value: number, endTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
}
export interface AudioNodeLike {
  connect(destination: AudioNodeLike | AudioParamLike): unknown;
  disconnect(): unknown;
}
export interface OscillatorLike extends AudioNodeLike {
  type: string;
  readonly frequency: AudioParamLike;
  start(when?: number): unknown;
  stop(when?: number): unknown;
}
export interface GainLike extends AudioNodeLike {
  readonly gain: AudioParamLike;
}
export interface FilterLike extends AudioNodeLike {
  type: string;
  readonly frequency: AudioParamLike;
  readonly Q: AudioParamLike;
}
export interface AudioContextLike {
  readonly currentTime: number;
  readonly destination: AudioNodeLike;
  createOscillator(): OscillatorLike;
  createGain(): GainLike;
  createBiquadFilter(): FilterLike;
}

const ATTACK_S = 0.005;
const SILENT = 0.0001;

/** Plays a score now. Returns a function that silences it early. */
export function playScore(context: AudioContextLike, score: Score, volume: number): () => void {
  const t0 = context.currentTime + 0.01;
  const master = context.createGain();
  master.gain.setValueAtTime(Math.min(1, Math.max(0, volume)) * 0.5, t0);
  // A "small speaker" band-pass.
  const speaker = context.createBiquadFilter();
  speaker.type = 'bandpass';
  speaker.frequency.setValueAtTime(1500, t0);
  speaker.Q.setValueAtTime(0.7, t0);
  master.connect(speaker);
  speaker.connect(context.destination);

  const sources: OscillatorLike[] = [];
  for (const note of score.notes) {
    const start = t0 + note.atMs / 1000;
    const end = start + note.durMs / 1000;
    const oscillator = context.createOscillator();
    oscillator.type = note.wave;
    oscillator.frequency.setValueAtTime(note.fromHz, start);
    oscillator.frequency.exponentialRampToValueAtTime(note.toHz, end);
    const envelope = context.createGain();
    envelope.gain.setValueAtTime(SILENT, start);
    envelope.gain.linearRampToValueAtTime(Math.max(SILENT, note.gain), start + ATTACK_S);
    envelope.gain.exponentialRampToValueAtTime(SILENT, end);
    oscillator.connect(envelope);
    envelope.connect(master);
    if (note.fm) {
      const modulator = context.createOscillator();
      modulator.type = 'sine';
      modulator.frequency.setValueAtTime(note.fromHz * note.fm.ratio, start);
      const depth = context.createGain();
      depth.gain.setValueAtTime(note.fm.depth, start);
      modulator.connect(depth);
      depth.connect(oscillator.frequency);
      modulator.start(start);
      modulator.stop(end);
      sources.push(modulator);
    }
    oscillator.start(start);
    oscillator.stop(end + 0.02);
    sources.push(oscillator);
  }
  return () => {
    const now = context.currentTime;
    master.gain.setValueAtTime(master.gain.value, now);
    master.gain.linearRampToValueAtTime(0, now + 0.02);
    for (const source of sources) {
      try {
        source.stop(now + 0.03);
      } catch {
        // Already stopped.
      }
    }
  };
}
