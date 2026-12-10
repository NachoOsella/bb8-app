import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { duration } from '../format';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors } from '../theme';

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
      <Text maxFontSizeMultiplier={1.3} numberOfLines={1} style={styles.text}>Recording {elapsed}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  clock: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  dot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.red },
  text: { color: colors.ink, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
});
