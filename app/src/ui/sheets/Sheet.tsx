import { useEffect, type ReactNode } from 'react';
import { BackHandler, StyleSheet, View } from 'react-native';
import { Key } from '../components/Key';
import { RecordingClock } from '../components/RecordingClock';
import { Title } from '../components/Type';
import { useRuntimeSnapshot } from '../hooks/useRuntime';
import { space } from '../theme';
import { DiagnosticsBody, DiagnosticsSubtitle } from './Diagnostics';
import { MapBody, MapSubtitle } from './Map';
import { PersonalityBody, PersonalitySubtitle } from './Personality';
import { RoomsBody, RoomsSubtitle } from './Rooms';
import { SessionsBody, SessionsSubtitle } from './Sessions';
import { SetupBody, SetupSubtitle } from './Setup';

export type SheetName = 'sessions' | 'setup' | 'diagnostics' | 'map' | 'rooms' | 'personality';

type SheetProps = { onOpen: (sheet: SheetName) => void; onClose: () => void };
type Contents = { title: string; subtitle: ReactNode; body: (props: SheetProps) => ReactNode };

const SHEETS: Record<SheetName, Contents> = {
  sessions: { title: 'Stats', subtitle: <SessionsSubtitle />, body: () => <SessionsBody /> },
  setup: {
    title: 'Setup',
    subtitle: <SetupSubtitle />,
    body: ({ onOpen, onClose }) => (
      <SetupBody onOpenDiagnostics={() => onOpen('diagnostics')} onOpenPersonality={() => onOpen('personality')} onClose={onClose} />
    ),
  },
  diagnostics: { title: 'Diagnostics', subtitle: <DiagnosticsSubtitle />, body: () => <DiagnosticsBody /> },
  map: { title: 'Map', subtitle: <MapSubtitle />, body: ({ onOpen }) => <MapBody onOpenRooms={() => onOpen('rooms')} /> },
  personality: { title: 'Personality', subtitle: <PersonalitySubtitle />, body: () => <PersonalityBody /> },
  rooms: { title: 'Rooms', subtitle: <RoomsSubtitle />, body: ({ onOpen }) => <RoomsBody onBack={() => onOpen('map')} /> },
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
          <Title>{title}</Title>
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
export function SheetBody({ sheet, onOpen, onClose }: { sheet: SheetName } & SheetProps) {
  return <View style={styles.body}>{SHEETS[sheet].body({ onOpen, onClose })}</View>;
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  text: { flex: 1 },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  body: { flex: 1 },
});
