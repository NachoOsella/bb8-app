import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { duration } from '../format';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors } from '../theme';
import { Body } from './Type';

/** Red dot and elapsed time; nothing while not recording. Only this leaf ticks. */
export function RecordingClock() {
  const elapsed = useRecordingElapsed();
  return elapsed === null ? null : (
    <View accessible accessibilityLabel={`Recording, ${elapsed}`} style={styles.clock}>
      <View style={styles.dot} />
      <Body numberOfLines={1} color={colors.textPrimary}>Recording {elapsed}</Body>
    </View>
  );
}

/** How long the recording has run ("1:23"), ticking once a second; null while not recording. */
export function useRecordingElapsed(): string | null {
  const startedAtMs = useRuntimeSnapshot(snapshot => snapshot.recordingStartedAtMs);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (startedAtMs === null) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAtMs]);

  return startedAtMs === null ? null : duration(nowMs - startedAtMs);
}

const styles = StyleSheet.create({
  clock: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.stop },
});
