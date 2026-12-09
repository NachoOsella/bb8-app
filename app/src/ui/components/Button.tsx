import { Pressable, StyleSheet, Text } from 'react-native';
import { colors, radius, space, touchTarget } from '../theme';

type Props = {
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
};

export function Button({ label, onPress, primary = false, disabled = false, accessibilityLabel = label }: Props) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button, primary && styles.primary, pressed && styles.pressed, disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.label, primary && styles.primaryLabel]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: touchTarget, paddingHorizontal: space.md, paddingVertical: space.sm,
    alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.control, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.raised,
  },
  primary: { borderColor: colors.accent, backgroundColor: colors.accent },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.4 },
  label: { color: colors.text, fontSize: 15, fontWeight: '600', textAlign: 'center' },
  primaryLabel: { color: colors.onAccent },
});
