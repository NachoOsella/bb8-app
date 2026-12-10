import { StyleSheet, View } from 'react-native';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, space } from '../theme';
import { Key } from './Key';
import { Body, Label, Reading } from './Type';

export function AimPanel({ compact }: { compact: boolean }) {
  const runtime = useRuntime();

  return (
    <View style={[styles.panel, compact && styles.panelCompact]}>
      <View style={styles.text}>
        <Body accessibilityLiveRegion="polite" color={colors.white} style={styles.instruction}>
          Turn the dial until BB-8’s blue light points at you, as drawn below
        </Body>
        {!compact && <Body>Then pushing the stick up sends it away from you.</Body>}
      </View>
      <Heading compact={compact} />
      <View style={styles.row}>
        <Key label="Cancel" onPress={() => void runtime.cancelAim()} />
        <Key label="Set forward" latched onPress={() => void runtime.confirmAim()} />
      </View>
    </View>
  );
}

/** On its own so a turning dial re-renders this readout and nothing else. */
function Heading({ compact }: { compact: boolean }) {
  const degrees = useRuntimeSnapshot(snapshot => snapshot.aimHeadingDeg);
  return (
    <View accessible accessibilityLabel={`Heading ${degrees} degrees`} accessibilityLiveRegion="polite">
      <Label>Heading</Label>
      <Reading maxFontSizeMultiplier={1} style={[styles.value, compact && styles.valueCompact]}>{degrees}°</Reading>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { flexGrow: 1, justifyContent: 'center', gap: space.lg, paddingHorizontal: EDGE, paddingVertical: 12 },
  panelCompact: { gap: 12, paddingVertical: space.sm },
  text: { gap: space.xs },
  instruction: { fontSize: 18, lineHeight: 25 },
  row: { flexDirection: 'row', gap: space.sm },
  value: { fontSize: 60, lineHeight: 66 },
  valueCompact: { fontSize: 44, lineHeight: 50 },
});
