import { StyleSheet, View } from 'react-native';
import { intentLine, MODES, type DrivingMode } from '../format';
import { useCueLine } from '../hooks/useCueLine';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, space } from '../theme';
import { Button } from './Button';
import { StatusChip } from './StatusChip';
import { Body, Small } from './Type';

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
export function TaskCard({ mode, room }: { mode: DrivingMode; room: number }) {
  const runtime = useRuntime();
  // The same line the Map's HUD card shows. Patrol is not Phase 10's, so it keeps its own words.
  const intent = useRuntimeSnapshot(snapshot => (mode === 'patrol' ? null : intentLine(snapshot.phase10)));
  const cue = useCueLine();
  const task = MODES[mode];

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
        <Button variant="primary" label={task.stop} accessibilityLabel={task.stopAccessibility} onPress={stop} />
      </View>
      {intentLines > 0 && (
        <Body color={colors.textPrimary} numberOfLines={intentLines}>{intent ?? task.line}</Body>
      )}
      {showCue && <Small color={colors.cyan} numberOfLines={1}>{cue}</Small>}
      {takeOver && <Small style={styles.takeOver}>Touch the dial to take over.</Small>}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: space.xs },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md, minHeight: HEADER },
  takeOver: { marginTop: space.xs },
});
