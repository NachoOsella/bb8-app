import { useKeepAwake } from 'expo-keep-awake';
import { useCallback, useState } from 'react';
import { StatusBar, StyleSheet, View } from 'react-native';
import { Faceplate } from './components/Faceplate';
import { NoticeProvider } from './components/NoticeSlot';
import { useRuntimeSnapshot } from './hooks/useRuntime';
import { ConnectScreen } from './screens/ConnectScreen';
import { DriveScreen } from './screens/DriveScreen';
import { PARENT, SheetBody, SheetHeader, survivingSheet, type SheetName } from './sheets/Sheet';
import { colors } from './theme';

// Expo draws edge-to-edge and React Native exposes no bottom inset on Android, so reserve
// the height of the three-button bar: STOP must never sit under system navigation.
const BOTTOM_INSET = 48;

/**
 * The connection picks the screen: Drive while the robot is ready, Connect otherwise. At most one
 * sheet is open; Back goes to its parent (`PARENT`). When the connection ends, a sheet that needs
 * the robot gives way to its nearest ancestor that does not, or closes. Over Drive a sheet takes
 * the top bar and the stage, so STOP and the dial keep working; otherwise it fills the screen.
 */
export function AppShell() {
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');
  const busy = useRuntimeSnapshot(snapshot => snapshot.mode !== 'manual' || snapshot.recording);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const shown = survivingSheet(sheet, ready);
  if (shown !== sheet) setSheet(shown);
  const close = useCallback(() => setSheet(null), []);
  const back = useCallback(() => setSheet(current => current && PARENT[current]), []);

  return (
    <NoticeProvider>
      <View style={styles.shell}>
        {(busy || shown === 'map') && <KeepAwake />}
        {ready ? <DriveScreen sheet={shown} onOpen={setSheet} onBack={back} onClose={close} />
          : shown ? (
            <Faceplate topBar={<SheetHeader sheet={shown} onBack={back} onClose={close} />}>
              <SheetBody sheet={shown} onOpen={setSheet} onClose={close} />
            </Faceplate>
          ) : <ConnectScreen onOpen={setSheet} />}
      </View>
    </NoticeProvider>
  );
}

function KeepAwake() {
  useKeepAwake();
  return null;
}

const styles = StyleSheet.create({
  shell: {
    flex: 1, backgroundColor: colors.ground,
    paddingTop: StatusBar.currentHeight ?? 0, paddingBottom: BOTTOM_INSET,
  },
});
