import { Pressable, StyleSheet, Text, View } from 'react-native';
import { errorMessage } from '../format';
import { useRuntime, useRuntimeSnapshot } from '../hooks/useRuntime';
import { colors, space, touchTarget } from '../theme';

export function ErrorBanner() {
  const runtime = useRuntime();
  const error = useRuntimeSnapshot(snapshot => snapshot.lastError);
  const sessionError = useRuntimeSnapshot(snapshot => snapshot.sessionError);
  const message = error ? errorMessage(error) : sessionError && `Recording problem: ${sessionError}`;
  if (!message) return null;

  return (
    <View accessibilityLiveRegion="assertive" style={styles.banner}>
      <Text numberOfLines={5} style={styles.message}>{message}</Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => runtime.clearError()}
        style={({ pressed }) => [styles.dismiss, pressed && styles.pressed]}
      >
        <Text style={styles.dismissText}>Dismiss</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row', alignItems: 'center',
    marginHorizontal: space.md, marginTop: 12, paddingLeft: space.md,
    borderRadius: 14, borderWidth: 1, borderColor: colors.danger, backgroundColor: colors.plate,
  },
  message: { flex: 1, paddingVertical: 12, color: colors.ink, fontSize: 14, lineHeight: 20 },
  dismiss: {
    alignSelf: 'stretch', minHeight: touchTarget, justifyContent: 'center', paddingHorizontal: space.md,
  },
  pressed: { opacity: 0.6 },
  dismissText: { color: colors.ink, fontSize: 14, fontWeight: '500', textDecorationLine: 'underline' },
});
