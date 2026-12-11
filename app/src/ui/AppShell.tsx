import { useKeepAwake } from 'expo-keep-awake';
import { useCallback, useState } from 'react';
import { StatusBar, StyleSheet, View } from 'react-native';
import { Faceplate } from './components/Faceplate';
import { useRuntimeSnapshot } from './hooks/useRuntime';
import { ConnectScreen } from './screens/ConnectScreen';
import { DriveScreen } from './screens/DriveScreen';
import { SheetBody, SheetHeader, type SheetName } from './sheets/Sheet';
import { colors } from './theme';

// Expo draws edge-to-edge and React Native exposes no bottom inset on Android, so reserve
// the height of the three-button bar: STOP must never sit under system navigation.
const BOTTOM_INSET = 48;

/**
 * The connection picks the screen: Drive while the robot is ready, Connect otherwise. An open sheet
 * stays open across that change, except the map. Over Drive it covers everything but the two discs, so STOP and the
 * joystick keep working; otherwise it fills the screen.
 */
export function AppShell() {
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');
  const busy = useRuntimeSnapshot(snapshot => snapshot.mode !== 'manual' || snapshot.recording);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const close = useCallback(() => setSheet(null), []);
  if ((sheet === 'map' || sheet === 'rooms' || sheet === 'setup' || sheet === 'personality') && !ready) setSheet(null); // robot-only sheets end with the connection

  return (
    <View style={styles.shell}>
      {(busy || sheet === 'map') && <KeepAwake />}
      {ready ? <DriveScreen sheet={sheet} onOpen={setSheet} onClose={close} />
        : sheet ? (
          <Faceplate header={<SheetHeader sheet={sheet} onClose={close} />}>
            <SheetBody sheet={sheet} onOpen={setSheet} onClose={close} />
          </Faceplate>
        ) : <ConnectScreen onOpen={setSheet} />}
    </View>
  );
}

function KeepAwake() {
  useKeepAwake();
  return null;
}

const styles = StyleSheet.create({
  shell: {
    flex: 1, backgroundColor: colors.space,
    paddingTop: StatusBar.currentHeight ?? 0, paddingBottom: BOTTOM_INSET,
  },
});
