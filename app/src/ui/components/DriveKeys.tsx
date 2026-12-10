import { StyleSheet, View } from 'react-native';
import { isCritical } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { EDGE, space } from '../theme';
import { Key } from './Key';

type Props = { patrolling: boolean; recording: boolean; onMap: () => void };

export function DriveKeys({ patrolling, recording, onMap }: Props) {
  const runtime = useRuntime();
  const critical = useRuntimeSnapshot(snapshot => isCritical(snapshot.battery));

  return (
    <View style={styles.keys}>
      <Key label="Aim" accessibilityLabel="Aim BB-8" onPress={() => void runtime.beginAim()} />
      <Key
        label={patrolling ? 'Stop patrol' : 'Patrol'}
        accessibilityLabel={patrolling ? 'Stop patrol' : 'Start patrol'}
        accessibilityHint={patrolling ? undefined : 'BB-8 drives by itself until you stop it or touch the joystick'}
        latched={patrolling}
        disabled={critical && !patrolling}
        onPress={() => (patrolling ? void runtime.stopPatrol() : runtime.startPatrol())}
      />
      <Key
        label={recording ? 'Stop rec' : 'Record'}
        accessibilityLabel={recording ? 'Stop recording' : 'Start recording'}
        latched={recording}
        onPress={() => (recording ? void runtime.stopRecording() : runtime.startRecording())}
      />
      <Key label="Map" accessibilityLabel="Open the map" onPress={onMap} />
    </View>
  );
}

const styles = StyleSheet.create({
  keys: { flexDirection: 'row', gap: space.sm, paddingHorizontal: EDGE },
});
