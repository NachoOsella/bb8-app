import { Pressable, StyleSheet } from 'react-native';
import { colors, touchTarget } from '../theme';
import { Label } from './Type';

type Props = { label: string; accessibilityLabel?: string; disabled?: boolean; onPress: () => void };

/** A quiet action under a header. */
export function HeaderLink({ label, accessibilityLabel, disabled, onPress }: Props) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={styles.link}
    >
      {({ pressed }) => (
        <Label color={disabled ? colors.faint : pressed ? colors.cream : colors.text} style={styles.text}>{label}</Label>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  link: { minWidth: touchTarget, minHeight: touchTarget, marginVertical: -8, justifyContent: 'center' },
  text: { fontSize: 12 },
});
