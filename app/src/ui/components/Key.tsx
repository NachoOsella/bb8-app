import { Pressable, StyleSheet, Text, type PressableProps } from 'react-native';
import { colors, touchTarget } from '../theme';

type Props = Omit<PressableProps, 'style' | 'children'> & {
  label: string;
  /** Pushed in: the key's function is running, and pressing it again ends it. */
  latched?: boolean;
};

/** A raised push button. Keys in a row share its width. */
export function Key({ label, latched, disabled, ...pressable }: Props) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      {...pressable}
      style={({ pressed }) => [
        styles.key, pressed && styles.pressed, latched && styles.latched, disabled && styles.disabled,
      ]}
    >
      <Text
        maxFontSizeMultiplier={1.2}
        numberOfLines={1}
        style={[styles.label, latched && styles.labelLatched, disabled && styles.labelDisabled]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  key: {
    flexGrow: 1, minHeight: touchTarget, paddingHorizontal: 12, borderRadius: touchTarget / 2,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.plate, boxShadow: '0 1px 3px rgba(0, 0, 0, 0.28)',
  },
  pressed: { backgroundColor: colors.recess, boxShadow: 'none' },
  latched: { backgroundColor: colors.ink, boxShadow: 'none' },
  disabled: { backgroundColor: 'transparent', boxShadow: 'none' },
  label: { color: colors.ink, fontSize: 15, lineHeight: 20, fontWeight: '500' },
  labelLatched: { color: colors.bone },
  labelDisabled: { color: colors.muted },
});
