import { StyleSheet, View } from 'react-native';
import { useRuntime } from '../hooks/useRuntime';
import { colors, EDGE, space } from '../theme';
import { Key } from './Key';
import { Body } from './Type';

/** Until BB-8 is aimed, up is whichever way it faced on connecting. Says so, and leads to Aim. */
export function AimCue() {
  const runtime = useRuntime();
  return (
    <View style={styles.cue}>
      <Body color={colors.white} style={styles.text}>Up is the way BB-8 first faced. Aim it, and up is away from you.</Body>
      <View style={styles.key}>
        <Key label="Aim now" accessibilityLabel="Aim BB-8 now" latched onPress={() => void runtime.beginAim()} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  cue: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: EDGE, paddingTop: 12 },
  text: { flex: 1 },
  key: { width: 104, flexDirection: 'row' },
});
