import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { duration } from '../format';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors } from '../theme';
import { Body } from './Type';

/** Red dot and elapsed time; nothing while not recording. Only this leaf ticks. */
export function RecordingClock() {
  const startedAtMs = useRuntimeSnapshot(snapshot => snapshot.recordingStartedAtMs);
  return startedAtMs === null ? null : <Running startedAtMs={startedAtMs} />;
}

function Running({ startedAtMs }: { startedAtMs: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const elapsed = duration(nowMs - startedAtMs);
  return (
    <View accessible accessibilityLabel={`Recording, ${elapsed}`} style={styles.clock}>
      <View style={styles.dot} />
      <Body numberOfLines={1} color={colors.white}>Recording {elapsed}</Body>
    </View>
  );
}

const styles = StyleSheet.create({
  clock: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: colors.red },
});
