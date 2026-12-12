import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import type { RuntimeMode } from '../../runtime';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, space } from '../theme';
import { Button } from './Button';
import { StatusChip } from './StatusChip';
import { Body, Small } from './Type';

type Task = {
  /** What BB-8 is doing, as the card's label. */
  label: string;
  /** A plain line when Phase 10 says nothing better. */
  line: string;
  /** The one key that ends it, named by what pressing it does. */
  stop: string;
  stopAccessibility?: string;
};

/** Every mode in which BB-8 drives itself, in the driver's words (ia.md §5.5). */
export const TASKS: Record<Exclude<RuntimeMode, 'manual'>, Task> = {
  patrol: { label: 'Patrolling', line: 'Wandering and turning away from bumps.', stop: 'Stop patrol' },
  explore: { label: 'Exploring', line: 'Mapping the room by itself.', stop: 'Stop exploring' },
  wallFollow: { label: 'Exploring', line: 'Following a wall.', stop: 'Stop exploring' },
  relocalize: { label: 'Finding its place', line: 'Looking for a known wall.', stop: 'Stop', stopAccessibility: 'Stop finding its place' },
  goTo: { label: 'Going to a spot', line: 'Heading to the spot you tapped.', stop: 'Cancel', stopAccessibility: 'Cancel going to the spot' },
  returnHome: { label: 'Returning home', line: 'Heading home.', stop: 'Stop going home' },
};

const CUE_SHOWN_MS = 4000;

/** Heights in dp at font scale 1, so the stage can say how much of the card fits. */
const HEADER = control.height;
const LINE = 22;
const SMALL = 18;

/** The card with its label, stop key, take-over line and a one-line intent. */
export const TASK_CARD_HEIGHT = HEADER + space.sm + SMALL + space.xs + LINE;
/** The least it needs: its label and stop key. */
export const TASK_CARD_MIN_HEIGHT = HEADER;

/**
 * While BB-8 drives itself: what it is doing, why (Phase 10's intent line), the cue it just reacted
 * to, the one key that ends it, and that the dial takes over. `room` is the height it may use; the
 * label and the stop key always show, then the take-over line, the intent and the cue as room allows.
 */
export function TaskCard({ mode, room }: { mode: Exclude<RuntimeMode, 'manual'>; room: number }) {
  const runtime = useRuntime();
  const intent = useRuntimeSnapshot(snapshot => (mode === 'patrol' ? null : snapshot.phase10?.intentSummary ?? null));
  const cue = useCueLine();
  const task = TASKS[mode];

  let left = room - HEADER;
  const fits = (height: number) => {
    if (left < height) return false;
    left -= height;
    return true;
  };
  const takeOver = fits(space.sm + SMALL);
  const intentLines = fits(space.xs + 2 * LINE) ? 2 : fits(space.xs + LINE) ? 1 : 0;
  const showCue = cue !== null && fits(space.xs + SMALL);

  const stop = () => void (mode === 'patrol' ? runtime.stopPatrol() : runtime.stopAutonomy());

  return (
    <View accessibilityLiveRegion="polite" style={styles.card}>
      <View style={styles.header}>
        <StatusChip variant="running" text={task.label} />
        <Button label={task.stop} accessibilityLabel={task.stopAccessibility} onPress={stop} />
      </View>
      {intentLines > 0 && (
        <Body color={colors.textPrimary} numberOfLines={intentLines}>{intent ?? task.line}</Body>
      )}
      {showCue && <Small color={colors.cyan} numberOfLines={1}>{cue}</Small>}
      {takeOver && <Small style={styles.takeOver}>Touch the dial to take over.</Small>}
    </View>
  );
}

/** The last cue BB-8 reacted to (13B), for a few seconds after it happened. */
function useCueLine(): string | null {
  const cue = useRuntimeSnapshot(snapshot => snapshot.autonomyCue);
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!cue) return;
    setShown(cue.text);
    const timer = setTimeout(() => setShown(null), CUE_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [cue]);
  return shown;
}

const styles = StyleSheet.create({
  card: { gap: space.xs },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md, minHeight: HEADER },
  takeOver: { marginTop: space.xs },
});
