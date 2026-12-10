import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, space, touchTarget } from '../theme';

export function AimPanel({ compact }: { compact: boolean }) {
  const runtime = useRuntime();

  return (
    <View style={[styles.panel, compact && styles.panelCompact]}>
      <Text accessibilityLiveRegion="polite" style={styles.instruction}>Turn until the blue light faces you</Text>
      <View style={styles.row}>
        <Heading compact={compact} />
        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            onPress={() => void runtime.confirmAim()}
            style={({ pressed }) => [styles.button, styles.confirm, pressed && styles.confirmPressed]}
          >
            <Text maxFontSizeMultiplier={1.3} style={styles.confirmText}>Set forward</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => void runtime.cancelAim()}
            style={({ pressed }) => [styles.button, styles.cancel, pressed && styles.cancelPressed]}
          >
            <Text maxFontSizeMultiplier={1.3} style={styles.cancelText}>Cancel</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

/** On its own so a turning dial re-renders this readout and nothing else. */
function Heading({ compact }: { compact: boolean }) {
  const degrees = useRuntimeSnapshot(snapshot => snapshot.aimHeadingDeg);
  return (
    <View accessible accessibilityLabel={`Heading ${degrees} degrees`} accessibilityLiveRegion="polite">
      <Text style={styles.label}>Heading</Text>
      <Text maxFontSizeMultiplier={1} style={[styles.value, compact && styles.valueCompact]}>{degrees}°</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { flexGrow: 1, justifyContent: 'center', gap: space.lg, paddingHorizontal: space.lg, paddingVertical: 12 },
  panelCompact: { gap: 12, paddingVertical: space.sm },
  instruction: { color: colors.ink, fontSize: 17, lineHeight: 24, fontWeight: '500' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  label: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  value: {
    color: colors.ink, fontSize: 60, lineHeight: 64, letterSpacing: -2, marginLeft: -3,
    includeFontPadding: false, fontVariant: ['tabular-nums'],
  },
  valueCompact: { fontSize: 48, lineHeight: 52 },
  actions: { width: 168, gap: space.sm },
  button: { minHeight: touchTarget, borderRadius: touchTarget / 2, alignItems: 'center', justifyContent: 'center' },
  confirm: { backgroundColor: colors.orange },
  confirmPressed: { backgroundColor: colors.orangePressed },
  confirmText: { color: colors.ink, fontSize: 17, lineHeight: 22, fontWeight: '500' },
  cancel: { borderWidth: 2, borderColor: colors.ink },
  cancelPressed: { backgroundColor: colors.recess },
  cancelText: { color: colors.ink, fontSize: 17, lineHeight: 22 },
});
