import { useEffect, type ReactNode } from 'react';
import { BackHandler, StyleSheet, Text, View } from 'react-native';
import { Key } from '../components/Key';
import { RecordingClock } from '../components/RecordingClock';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, space } from '../theme';
import { DiagnosticsBody, DiagnosticsSubtitle } from './Diagnostics';
import { MapBody, MapSubtitle } from './Map';
import { SessionsBody, SessionsSubtitle } from './Sessions';

export type SheetName = 'sessions' | 'diagnostics' | 'map';

type Contents = { title: string; subtitle: ReactNode; body: ReactNode };

const SHEETS: Record<SheetName, Contents> = {
  sessions: { title: 'Sessions', subtitle: <SessionsSubtitle />, body: <SessionsBody /> },
  diagnostics: { title: 'Diagnostics', subtitle: <DiagnosticsSubtitle />, body: <DiagnosticsBody /> },
  map: { title: 'Map', subtitle: <MapSubtitle />, body: <MapBody /> },
};

/** Takes the place of a Faceplate's header. Android's Back closes the sheet too. */
export function SheetHeader({ sheet, onClose }: { sheet: SheetName; onClose: () => void }) {
  const recording = useRuntimeSnapshot(snapshot => snapshot.recording);
  const { title, subtitle } = SHEETS[sheet];
  // Elsewhere the clock takes the subtitle's place, but the map's subtitle is the robot's position.
  const clockBesideTitle = recording && sheet === 'map';

  useEffect(() => {
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => back.remove();
  }, [onClose]);

  return (
    <View style={styles.header}>
      <View style={styles.text}>
        <View style={styles.titleLine}>
          <Text accessibilityRole="header" maxFontSizeMultiplier={1.3} style={styles.title}>{title}</Text>
          {clockBesideTitle && <RecordingClock />}
        </View>
        {recording && !clockBesideTitle ? <RecordingClock /> : subtitle}
      </View>
      <View>
        <Key label="Close" accessibilityLabel={`Close ${title}`} onPress={onClose} />
      </View>
    </View>
  );
}

/** Takes the place of a Faceplate's middle. */
export function SheetBody({ sheet }: { sheet: SheetName }) {
  return <View style={styles.body}>{SHEETS[sheet].body}</View>;
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  text: { flex: 1 },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { color: colors.ink, fontSize: 26, lineHeight: 32, fontWeight: '500', letterSpacing: -0.3 },
  body: { flex: 1 },
});
