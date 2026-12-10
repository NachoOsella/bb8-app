import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { measure, plural } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, space } from '../theme';
import { Key } from './Key';
import { RecordingClock } from './RecordingClock';

const MARKS = ['Bump', 'Corner', 'Slip'] as const;
const MARKED_MS = 1500;

/** What the robot is doing by itself and what is being recorded. Takes the light's place meanwhile. */
export function LivePanel({ patrolling, recording, compact }: {
  patrolling: boolean;
  recording: boolean;
  compact: boolean;
}) {
  return (
    <View style={[styles.panel, compact && styles.panelCompact]}>
      {patrolling && <Patrol compact={compact} />}
      {recording && <Recording />}
    </View>
  );
}

function Patrol({ compact }: { compact: boolean }) {
  const bumps = useRuntimeSnapshot(snapshot => snapshot.collisionCount);
  const x = measure(useRuntimeSnapshot(snapshot => snapshot.latestSample?.locatorX));
  const y = measure(useRuntimeSnapshot(snapshot => snapshot.latestSample?.locatorY));
  const value = [styles.value, compact && styles.valueCompact];

  return (
    <View style={styles.row}>
      <View accessible accessibilityLabel={`On patrol, ${plural(bumps, 'bump')}`}>
        <Text accessibilityLiveRegion="polite" maxFontSizeMultiplier={1.3} style={styles.label}>On patrol</Text>
        <Text maxFontSizeMultiplier={1.2} style={value}>{plural(bumps, 'bump')}</Text>
      </View>
      <View accessible accessibilityLabel={`Position X ${x}, Y ${y} centimeters`} style={styles.position}>
        <Text maxFontSizeMultiplier={1.3} style={styles.label}>Position X, Y in cm</Text>
        <Text maxFontSizeMultiplier={1.2} style={value}>{x}, {y}</Text>
      </View>
    </View>
  );
}

function Recording() {
  const runtime = useRuntime();
  const [marked, setMarked] = useState<{ label: string }>();

  useEffect(() => {
    if (!marked) return;
    const timer = setTimeout(() => setMarked(undefined), MARKED_MS);
    return () => clearTimeout(timer);
  }, [marked]);

  const mark = (label: string) => {
    runtime.addMark(label);
    setMarked({ label });
  };

  return (
    <View style={styles.recording}>
      <View style={styles.row}>
        <RecordingClock />
        {marked
          ? <Text accessibilityLiveRegion="polite" maxFontSizeMultiplier={1.3} style={styles.marked}>{marked.label} marked</Text>
          : <EventCount />}
      </View>
      <View style={styles.marks}>
        {MARKS.map(label => <MarkKey key={label} label={label} onMark={mark} />)}
      </View>
    </View>
  );
}

function EventCount() {
  const events = useRuntimeSnapshot(snapshot => snapshot.recordingEvents);
  return (
    <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.label}>{plural(events, 'event')}</Text>
  );
}

/**
 * Marks on contact, like STOP, so it works with a thumb still on the joystick (which would block
 * onPress) and so the timestamp is the moment of the tap. onPress is left for TalkBack and switch
 * access, which send no touches.
 */
function MarkKey({ label, onMark }: { label: string; onMark: (label: string) => void }) {
  const touched = useRef(false);
  // Late, so the press that ends a touch never marks twice.
  const end = () => void setTimeout(() => { touched.current = false; }, 300);
  return (
    <Key
      label={label}
      accessibilityLabel={`Mark ${label}`}
      onTouchStart={() => {
        touched.current = true;
        onMark(label);
      }}
      onTouchEnd={end}
      onTouchCancel={end}
      onPress={() => {
        if (!touched.current) onMark(label);
      }}
    />
  );
}

const styles = StyleSheet.create({
  panel: { flexGrow: 1, justifyContent: 'center', gap: space.lg, paddingHorizontal: space.lg, paddingVertical: 12 },
  panelCompact: { gap: 6, paddingVertical: 3 },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md },
  label: { color: colors.muted, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
  marked: { color: colors.ink, fontSize: 14, lineHeight: 20, fontWeight: '500' },
  value: {
    color: colors.ink, fontSize: 32, lineHeight: 40, fontWeight: '500', letterSpacing: -0.5,
    fontVariant: ['tabular-nums'],
  },
  valueCompact: { fontSize: 22, lineHeight: 26, letterSpacing: -0.2 },
  position: { alignItems: 'flex-end' },
  recording: { gap: space.xs },
  marks: { flexDirection: 'row', gap: space.sm },
});
