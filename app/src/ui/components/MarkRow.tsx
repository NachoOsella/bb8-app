import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { plural } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, control, maxFontSize, radius, space, type } from '../theme';
import { Contact } from './Contact';
import { Label } from './Type';

const MARKS = ['Bump', 'Corner', 'Slip'] as const;
const MARKED_MS = 1500;

/** Heights in dp at font scale 1: the marks, and the line above them. */
export const MARK_KEYS_HEIGHT = control.height;
export const MARK_CAPTION_HEIGHT = 18 + space.sm;

/**
 * While recording: marks for what just happened, in the same place every time, under the left
 * thumb. Each fires the moment a finger lands, like STOP, so it works while driving and its
 * timestamp is the moment of the tap. Above them, when there is room (`caption`), the event count,
 * or which mark was just made.
 */
export function MarkRow({ caption }: { caption: boolean }) {
  const runtime = useRuntime();
  const [marked, setMarked] = useState<string>();

  useEffect(() => {
    if (!marked) return;
    const timer = setTimeout(() => setMarked(undefined), MARKED_MS);
    return () => clearTimeout(timer);
  }, [marked]);

  const mark = useCallback((label: string) => {
    runtime.addMark(label);
    setMarked(label);
  }, [runtime]);

  return (
    <View style={styles.slot}>
      {!caption ? null : marked
        ? <Label accessibilityLiveRegion="polite" color={colors.cream}>{marked} marked</Label>
        : <EventCount />}
      <View style={styles.marks}>
        {MARKS.map(label => <MarkKey key={label} label={label} onMark={mark} />)}
      </View>
    </View>
  );
}

function EventCount() {
  const events = useRuntimeSnapshot(snapshot => snapshot.recordingEvents);
  return <Label>{`Recording, ${plural(events, 'event')}`}</Label>;
}

/** Drawn like a button with an outline only: it marks, it does not open or start anything. */
function MarkKey({ label, onMark }: { label: string; onMark: (label: string) => void }) {
  const [down, setDown] = useState(false);
  const land = useCallback(() => {
    setDown(true);
    onMark(label);
  }, [label, onMark]);
  const lift = useCallback(() => setDown(false), []);
  return (
    <Contact onContact={land} onLift={lift}>
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={`Mark ${label}`}
        accessibilityActions={[{ name: 'activate' }]}
        onAccessibilityAction={() => onMark(label)}
        style={[styles.key, down && styles.down]}
      >
        <Text maxFontSizeMultiplier={maxFontSize.button} numberOfLines={1} style={[type.button, styles.label]}>{label}</Text>
      </View>
    </Contact>
  );
}

const styles = StyleSheet.create({
  slot: { gap: space.sm },
  marks: { flexDirection: 'row', gap: space.sm },
  key: {
    flex: 1, maxWidth: 96, minHeight: control.height, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: colors.stroke, borderRadius: radius.control,
  },
  down: { backgroundColor: colors.raisedHigh },
  label: { color: colors.textPrimary },
});
