import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import type { Phase10Status } from '../../runtime';
import { intentLine, measure, MODES } from '../format';
import { useCueLine } from '../hooks/useCueLine';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { useTap } from '../hooks/useTap';
import { colors, control, space } from '../theme';
import { Label, Small } from './Type';

/** Below this, Phase 10 is unsure where BB-8 is (doc 23, `localizationDegraded`). */
const UNSURE_BELOW = 0.48;
/** Wide enough for an intent line in two lines, narrow enough to leave the map in view. */
const CARD_MAX = 216;
/** How long the card stays after BB-8 arrives home and hands the wheel back. */
const ARRIVAL_SHOWN_MS = 10_000;

/**
 * The HUD card at the canvas's top left, while BB-8 drives itself or right after it arrives home:
 * what it is doing, the line Phase 10 writes for it (13B intent line, the same as Drive's task card), the cue it last reacted to,
 * and a warning line when it is unsure of its position. With Phase 10, a tap unfolds the details
 * (confidence, zones left, target, route) and folds them again.
 */
export function MapHud() {
  const mode = useRuntimeSnapshot(snapshot => snapshot.mode);
  const phase10 = useRuntimeSnapshot(snapshot => snapshot.phase10);
  const cue = useCueLine();
  const arrived = mode === 'manual' && !!phase10 && phase10.arrivalConfidence !== 'none';
  const arrivalShown = useShownFor(arrived, ARRIVAL_SHOWN_MS);
  const [open, setOpen] = useState(false);
  const { gesture, pressed, button } = useTap(() => setOpen(current => !current), { enabled: !!phase10 });

  if (mode === 'manual' && !arrivalShown) return null;

  const evidence = phase10?.arrivalConfidence === 'evidence';
  const head = mode === 'manual'
    ? { label: 'Arrived home', mark: evidence ? colors.cyan : colors.warning, round: true }
    : { label: MODES[mode].label, mark: colors.cream, round: false };
  const line = mode === 'manual'
    ? (evidence ? 'It found its home spot by the walls.' : 'Its home spot is estimated. Check BB-8 is on it.')
    : (mode === 'patrol' ? null : intentLine(phase10)) ?? MODES[mode].line;
  const unsure = mode !== 'manual' && !!phase10 && phase10.confidence < UNSURE_BELOW;
  const details = open && phase10 ? detailLines(phase10) : [];
  const spoken = [head.label, line, cue, unsure && phase10 ? unsureText(phase10) : null, ...details].filter(Boolean).join('. ');

  const card = (
    <View
      {...(phase10 ? button : { accessible: true })}
      accessibilityLabel={spoken}
      accessibilityHint={phase10 ? (open ? 'Hides the details' : 'Shows the details') : undefined}
      accessibilityState={phase10 ? { expanded: open } : undefined}
      accessibilityLiveRegion="polite"
      style={[styles.card, pressed && styles.pressed]}
    >
      <View style={styles.head}>
        <View style={[styles.mark, { backgroundColor: head.mark }, head.round && styles.round]} />
        <Label color={mode === 'manual' ? (evidence ? colors.cyan : colors.warning) : colors.cream} style={styles.label}>
          {head.label}
        </Label>
        {/* Says the card unfolds: + to show the details, − (U+2212, in Exo 2) to hide them. */}
        {phase10 && <Label importantForAccessibility="no">{open ? '−' : '+'}</Label>}
      </View>
      <Small color={colors.textPrimary} numberOfLines={3}>{line}</Small>
      {cue && <Small color={colors.cyan} numberOfLines={1}>{cue}</Small>}
      {unsure && !open && phase10 && <Small color={colors.warning} numberOfLines={1}>{unsureText(phase10)}</Small>}
      {details.length > 0 && (
        <View style={styles.details}>
          {details.map((detail, index) => (
            <Small
              key={detail}
              numberOfLines={1}
              color={index === 0 && unsure ? colors.warning : colors.textSecondary}
            >
              {detail}
            </Small>
          ))}
        </View>
      )}
    </View>
  );
  return phase10 ? <GestureDetector gesture={gesture}>{card}</GestureDetector> : card;
}

const unsureText = (phase10: Phase10Status) => `Unsure of its position (${Math.round(phase10.confidence * 100)}%)`;

/** The folded part: what an engineer reads, in words a driver can follow. */
function detailLines(phase10: Phase10Status): string[] {
  const lines = [`Position ${Math.round(phase10.confidence * 100)}% sure`];
  lines.push(phase10.pendingZones > 0
    ? `${phase10.pendingZones} ${phase10.pendingZones === 1 ? 'zone' : 'zones'} left to see`
    : 'No zones left to see');
  if (phase10.nextTarget) lines.push(`Next stop ${measure(phase10.nextTarget[0], 2)}, ${measure(phase10.nextTarget[1], 2)} m`);
  if (phase10.returnRouteMode) {
    lines.push(phase10.returnRouteMode === 'breadcrumbs' ? 'Route home: back along its trail' : 'Route home: direct');
  }
  if (phase10.arrivalConfidence !== 'none') {
    lines.push(phase10.arrivalConfidence === 'evidence' ? 'Home spot confirmed' : 'Home spot estimated');
  }
  return lines;
}

/** True while `active`, but for at most `ms` after it became so. */
function useShownFor(active: boolean, ms: number): boolean {
  const [shown, setShown] = useState(active);
  useEffect(() => {
    setShown(active);
    if (!active) return;
    const timer = setTimeout(() => setShown(false), ms);
    return () => clearTimeout(timer);
  }, [active, ms]);
  return shown && active;
}

const styles = StyleSheet.create({
  card: {
    alignSelf: 'flex-start', maxWidth: CARD_MAX, gap: space.xxs,
    paddingHorizontal: 10, paddingVertical: 8, backgroundColor: colors.raised,
  },
  pressed: { backgroundColor: colors.raisedHigh },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  label: { flexShrink: 1, marginRight: 'auto' },
  mark: { width: control.statusMark, height: control.statusMark },
  round: { borderRadius: 9999 },
  details: { gap: space.xxs, marginTop: space.xs, paddingTop: space.sm, borderTopWidth: 1, borderTopColor: colors.hairline },
});
