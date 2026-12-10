import { Pressable, StyleSheet, View } from 'react-native';
import { errorMessage } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, EDGE, space, touchTarget } from '../theme';
import { Body, Label } from './Type';

export function ErrorBanner() {
  const runtime = useRuntime();
  const error = useRuntimeSnapshot(snapshot => snapshot.lastError);
  const sessionError = useRuntimeSnapshot(snapshot => snapshot.sessionError);
  const message = error ? errorMessage(error) : sessionError && `Recording problem: ${sessionError}`;
  if (!message) return null;

  return (
    <View accessibilityLiveRegion="assertive" style={styles.banner}>
      <Body numberOfLines={5} color={colors.white} style={styles.message}>{message}</Body>
      <Pressable
        accessibilityRole="button"
        onPress={() => runtime.clearError()}
        style={({ pressed }) => [styles.dismiss, pressed && styles.pressed]}
      >
        <Label color={colors.danger}>Dismiss</Label>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row', alignItems: 'center', marginHorizontal: EDGE, marginTop: 10, paddingLeft: space.md,
    borderLeftWidth: 3, borderColor: colors.coral, backgroundColor: colors.coralDeep,
  },
  message: { flex: 1, paddingVertical: 10 },
  dismiss: { alignSelf: 'stretch', minHeight: touchTarget, justifyContent: 'center', paddingHorizontal: space.md },
  pressed: { opacity: 0.6 },
});
