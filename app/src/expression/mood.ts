// Doc 10 §Mood. Pure; no tests by policy (validate by listening).

export type Mood = {
  valence: number; // −1 (sad/annoyed) … +1 (happy)
  arousal: number; // 0 (calm) … 1 (agitated)
  confusion: number; // 0 … 1, from SLAM spread
};

export type MoodEvent =
  | { kind: 'collision'; strength: number } // 0 … 1
  | { kind: 'newObstacle' }
  | { kind: 'knownObstacleHit' }
  | { kind: 'lost' }
  | { kind: 'relocalized' }
  | { kind: 'goalReached' }
  | { kind: 'explorationDone' }
  | { kind: 'lowBattery' };

export const NEUTRAL_MOOD: Readonly<Mood> = { valence: 0, arousal: 0.2, confusion: 0 };

const DECAY_PER_S = 0.1;
// Spread at which confusion is full: the baseline reports 0, SLAM about 0.3 m when lost.
const CONFUSED_SPREAD_M = 0.3;

export function applyMoodEvent(mood: Mood, event: MoodEvent): Mood {
  const next = { ...mood };
  switch (event.kind) {
    case 'collision':
      next.arousal += 0.4 * event.strength;
      next.valence -= 0.2 * event.strength;
      break;
    case 'newObstacle':
      next.arousal += 0.2;
      next.valence += 0.1;
      break;
    case 'knownObstacleHit':
      next.confusion -= 0.3;
      break;
    case 'lost':
      next.confusion = 0.9;
      break;
    case 'relocalized':
      next.confusion = 0.1;
      next.valence += 0.3;
      break;
    case 'goalReached':
      next.valence += 0.4;
      break;
    case 'explorationDone':
      next.valence += 0.6;
      next.arousal += 0.3;
      break;
    case 'lowBattery':
      next.valence -= 0.3;
      next.arousal -= 0.3;
      break;
  }
  return clampMood(next);
}

/** Moves the mood toward neutral; confusion heads toward what the map's spread says. */
export function decayMood(mood: Mood, dtMs: number, spreadM: number): Mood {
  const k = 1 - Math.exp(-DECAY_PER_S * Math.max(0, dtMs) / 1000);
  const confusionTarget = Math.min(1, Math.max(0, spreadM) / CONFUSED_SPREAD_M);
  return clampMood({
    valence: mood.valence + (NEUTRAL_MOOD.valence - mood.valence) * k,
    arousal: mood.arousal + (NEUTRAL_MOOD.arousal - mood.arousal) * k,
    confusion: mood.confusion + (confusionTarget - mood.confusion) * k,
  });
}

function clampMood({ valence, arousal, confusion }: Mood): Mood {
  const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
  return { valence: clamp(valence, -1, 1), arousal: clamp(arousal, 0, 1), confusion: clamp(confusion, 0, 1) };
}
