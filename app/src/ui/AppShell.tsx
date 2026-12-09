import { StatusBar, StyleSheet, View } from 'react-native';
import { useRuntimeSnapshot } from './hooks/useRuntime';
import { ConnectScreen } from './screens/ConnectScreen';
import { DriveScreen } from './screens/DriveScreen';
import { colors } from './theme';

// Expo draws edge-to-edge and React Native exposes no bottom inset on Android, so reserve
// the height of the three-button bar: STOP must never sit under system navigation.
const BOTTOM_INSET = 48;

/** The connection picks the screen: Drive while the robot is ready, Connect otherwise. */
export function AppShell() {
  const ready = useRuntimeSnapshot(snapshot => snapshot.connection.kind === 'ready');
  return <View style={styles.shell}>{ready ? <DriveScreen /> : <ConnectScreen />}</View>;
}

const styles = StyleSheet.create({
  shell: {
    flex: 1, backgroundColor: colors.shell,
    paddingTop: StatusBar.currentHeight ?? 0, paddingBottom: BOTTOM_INSET,
  },
});
