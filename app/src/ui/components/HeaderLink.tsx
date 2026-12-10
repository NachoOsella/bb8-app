import { Pressable, StyleSheet, Text } from 'react-native';
import { colors, touchTarget } from '../theme';

type Props = { label: string; accessibilityLabel?: string; disabled?: boolean; onPress: () => void };

/** A quiet text action on a header's second line. */
export function HeaderLink({ label, accessibilityLabel, disabled, onPress }: Props) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.link, (pressed || disabled) && styles.dimmed]}
    >
      <Text maxFontSizeMultiplier={1.15} numberOfLines={1} style={styles.text}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // Looks one line tall; the 48 dp target grows up over the title.
  link: {
    minWidth: touchTarget, minHeight: touchTarget, marginTop: 20 - touchTarget, paddingHorizontal: 7,
    alignItems: 'center', justifyContent: 'flex-end',
  },
  dimmed: { opacity: 0.5 },
  text: { color: colors.muted, fontSize: 14, lineHeight: 20, textDecorationLine: 'underline' },
});
