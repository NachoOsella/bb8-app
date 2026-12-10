import { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { plural } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, space } from '../theme';
import { Contact } from './Contact';
import { Key } from './Key';
import { RecordingClock } from './RecordingClock';
import { Label } from './Type';

const MARKS = ['Bump', 'Corner', 'Slip'] as const;
const MARKED_MS = 1500;

/** What is being recorded, and marks for it. Takes the light's place meanwhile. */
export function RecordingPanel() {
  const runtime = useRuntime();
  const [marked, setMarked] = useState<{ label: string }>();

  useEffect(() => {
    if (!marked) return;
    const timer = setTimeout(() => setMarked(undefined), MARKED_MS);
    return () => clearTimeout(timer);
  }, [marked]);

  const mark = useCallback((label: string) => {
    runtime.addMark(label);
    setMarked({ label });
  }, [runtime]);

  return (
    <View style={styles.panel}>
      <View style={styles.row}>
        <RecordingClock />
        {marked
          ? <Label accessibilityLiveRegion="polite" color={colors.cream}>{marked.label} marked</Label>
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
  return <Label>{plural(events, 'event')}</Label>;
}

/** Marks on contact, like STOP, so it works while driving and its timestamp is the moment of the tap. */
function MarkKey({ label, onMark }: { label: string; onMark: (label: string) => void }) {
  const touched = useRef(false);
  const start = useCallback(() => {
    touched.current = true;
    onMark(label);
  }, [label, onMark]);
  // Late, so the press that ends a touch never marks twice.
  const end = useCallback(() => void setTimeout(() => { touched.current = false; }, 300), []);
  return (
    <Contact onContact={start} onLift={end}>
      <Key
        label={label}
        accessibilityLabel={`Mark ${label}`}
        onPress={() => {
          if (!touched.current) onMark(label);
        }}
      />
    </Contact>
  );
}

const styles = StyleSheet.create({
  panel: { gap: 6, paddingHorizontal: EDGE },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md },
  marks: { flexDirection: 'row', gap: space.sm },
});
